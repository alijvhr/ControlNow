/* Contract: validate panel operations and dispatch host commands through the selected transport. */
import { UFW_RULE_EDITOR, UFW_RULE_EXPORT } from './firewall.js';
import { buildUfwImport, buildUfwRule } from './firewall-rule.js';
import { systemdOperation } from './systemd-operations.js';
import { cronOperation } from './cron-operations.js';
import { usersOperation } from './users-operations.js';
import { sshHostOperation } from './ssh-host-operations.js';
import { vmHardwareOperation } from './vm-operations.js';
import { nginxLogFiles } from './nginx-log-files.js';
import { fileOperation } from './file-operations.js';
import { dnconfigOperation } from './dnconfig-operations.js';
import { ciOperation } from './ci-operations.js';
import { nginxSiteConfig, nginxSiteName } from './nginx-site.js';
import {
    CONTAINER_FORMAT,
    IMAGE_FORMAT,
    NETWORK_FORMAT,
    VOLUME_FORMAT,
    composeSummary,
    parseContainers,
    parseFilesystems,
    parseImages,
    parseInspect,
    parseListening,
    parseMetrics,
    parseNetworks,
    killCommand,
    parseProcesses,
    parseServices,
    parseStats,
    parseVolumes,
} from './host-parse.js';

const fail = (message, statusCode = 400) =>
    Object.assign(new Error(message), { statusCode });
const COMPOSE_OVERRIDES = ['compose.override.yaml', 'compose.override.yml', 'docker-compose.override.yaml', 'docker-compose.override.yml'];
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const name = (value, label = 'name') => {
    if (
        typeof value !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value) ||
        value === '.' ||
        value === '..'
    )
        throw fail(`Invalid ${label}`);
    return value;
};
const lines = (value) => {
    const n = value === undefined ? 200 : Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 1000)
        throw fail('lines must be between 1 and 1000');
    return n;
};
const safeName = (value) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
const readDockerLogs = async (command, profile, script) => {
    // A final record separator protects trailing whitespace from the command transport.
    const result = await command(profile, `${script} 2>&1 && printf '\\036'`, 120000);
    return { output: result.output.replace(/\x1e$/, '') };
};
const rowAction = (label, action, args, confirm) => ({
    label,
    action,
    args,
    ...(confirm ? { confirm } : {}),
});
const lifecycle = (status) => {
    const value = status.toLowerCase();
    if (
        /paused|restarting|dead|failed|unhealthy|unknown|crashed|blocked/.test(
            value,
        )
    )
        return 'warning';
    if (/^(up|running)(\b|\s)/.test(value)) return 'positive';
    return 'neutral';
};

/* Prints the panel sections whose tool exists; Compose also needs a service directory not starting with _. */
export const TOOLS_SCRIPT = `PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"; has() { command -v "$1" >/dev/null 2>&1; }
has docker && echo docker && for dir in /opt/services/[!_]*/; do [ -d "$dir" ] && echo compose; break; done
has virsh && echo vms; has nginx && echo nginx; has ufw && echo firewall
has systemctl && echo systemd; has journalctl && echo journal; has crontab && echo cron; true`;

/* One POSIX sh script; every section is optional so missing tools never abort it. */
const METRICS_SCRIPT = [
    'export LC_ALL=C',
    'echo @@stat; head -n 1 /proc/stat 2>/dev/null',
    "echo @@cpuinfo; grep -E '^(processor|model name|Model|Hardware)' /proc/cpuinfo 2>/dev/null",
    'echo @@nproc; nproc 2>/dev/null',
    'echo @@meminfo; cat /proc/meminfo 2>/dev/null',
    'echo @@df; df -P -B1 / 2>/dev/null | tail -n 1',
    'echo @@net; cat /proc/net/dev 2>/dev/null',
    'echo @@tcp; if command -v ss >/dev/null 2>&1; then ss -Htan 2>/dev/null | wc -l; else cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | grep -vc local_address; fi',
    'echo @@udp; if command -v ss >/dev/null 2>&1; then ss -Huan 2>/dev/null | wc -l; else cat /proc/net/udp /proc/net/udp6 2>/dev/null | grep -vc local_address; fi',
    'echo @@uptime; cat /proc/uptime 2>/dev/null',
    'echo @@load; cat /proc/loadavg 2>/dev/null',
    "echo @@os; grep -m1 '^PRETTY_NAME=' /etc/os-release 2>/dev/null",
    'echo @@kernel; uname -r 2>/dev/null',
    'echo @@addr; ip -o addr show scope global 2>/dev/null',
    'true',
].join('; ');

const CPU_LIMIT_FORMAT = '{{.Id}}\t{{.HostConfig.NanoCpus}}\t{{.HostConfig.CpuQuota}}\t{{.HostConfig.CpuPeriod}}\t{{.HostConfig.CpusetCpus}}';
const DOCKER_CPU_LIMITS = `if [ -n "$ids" ]; then
    echo @@cpus; docker info --format '{{.NCPU}}' 2>/dev/null
    echo @@limits; docker inspect --type container --format ${quote(CPU_LIMIT_FORMAT)} $ids 2>/dev/null
fi`;

/* Strip the parenthesized command before reading utime, stime and starttime from each stat record. */
const PROCESS_CPU_SAMPLE = String.raw`awk 'BEGIN {
    for (i = 1; i < ARGC; i++) {
        path = ARGV[i]
        stat = ""
        while ((getline part < path) > 0) stat = stat part
        close(path)
        if (stat !~ /^[0-9]+ \(/) continue
        pid = stat
        sub(/ .*/, "", pid)
        sub(/^.*\) /, "", stat)
        if (split(stat, fields, " ") >= 20) print pid, fields[12], fields[13], fields[20]
    }
}' /proc/[0-9]*/stat`;

/* Network is per non-host network namespace. CPU, disk and network use two /proc snapshots. */
const PROCESSES_SCRIPT = [
    'export LC_ALL=C',
    'h=$(readlink /proc/1/ns/net 2>/dev/null || readlink /proc/self/ns/net 2>/dev/null)',
    "nsl=$(ls -l /proc/[0-9]*/ns/net 2>/dev/null | awk -v h=\"$h\" '$NF!=h{split($(NF-2),p,\"/\"); print p[3], $NF}')",
    'sample() {',
    '  echo "@@uptime$1"; cut -d" " -f1 /proc/uptime',
    '  echo "@@cpu$1"; ' + PROCESS_CPU_SAMPLE,
    '  echo "@@$1"; grep -HE \'^(read|write)_bytes\' /proc/[0-9]*/io 2>/dev/null',
    '  echo "@@n$1"; printf \'%s\\n\' "$nsl" | awk \'NF&&!s[$2]++{f="/proc/"$1"/net/dev"; rx=tx=0; while((getline l<f)>0){if(l~/:/&&l!~/^ *lo:/){sub(/^[^:]*:/,"",l); split(l,a); rx+=a[1]; tx+=a[9]}} close(f); print $2, rx, tx}\'',
    '}',
    'echo @@ticks; getconf CLK_TCK 2>/dev/null',
    'sample a; sleep 1; sample b',
    'echo @@ps; { ps -eo pid=,user=,pmem=,rss=,args= 2>/dev/null || ps -o pid,user,args 2>/dev/null | awk \'NR>1{p=$1;u=$2;$1=$2="";sub(/^ +/,"");print p,u,0,0,$0}\'; } | cut -c1-300',
    'echo @@ns; printf \'%s\\n\' "$nsl"',
    'echo @@cg; grep -HE \'docker[-/][0-9a-f]{12,}\' /proc/[0-9]*/cgroup 2>/dev/null',
    'containers=$(docker ps --no-trunc --format \'{{.ID}}\\t{{.Names}}\' 2>/dev/null)',
    'echo @@docker; printf "%s\\n" "$containers"',
    'ids=$(printf "%s\\n" "$containers" | cut -f1)',
    DOCKER_CPU_LIMITS,
    'true',
].join('\n');

// Print "<path>\0<resolved path>\0" for every NUL-separated name that is a file.
const RESOLVE_FILES = 'xargs -0r sh -c \'for file do if [ -f "$file" ]; then printf "%s\\0%s\\0" "$file" "$(readlink -f -- "$file")"; fi; done\' sh';
const NGINX_LIST_SCRIPT = [
    'set -e',
    'for entry in /etc/nginx/sites-*; do',
    '  if [ -d "$entry" ]; then',
    '    find -H "$entry" -mindepth 1 -maxdepth 1 \\( -type f -o -type l \\) -print0',
    '  elif [ -f "$entry" ]; then',
    '    printf \'%s\\0\' "$entry"',
    '  fi',
    `done | ${RESOLVE_FILES}`,
].join('\n');
const NGINX_TEMPLATES = '/etc/nginx/templates';
const nginxFiles = (output) => {
    const paths = output.split('\0');
    return Array.from({ length: Math.floor(paths.length / 2) }, (_, i) => ({ path: paths[i * 2], readPath: paths[i * 2 + 1] }));
};
const nginxLogPath = (path) => {
    if (typeof path !== 'string' || !path.startsWith('/') || path.length > 4096 || /[\u0000-\u001f]/.test(path))
        throw fail('Invalid log path');
    return quote(path);
};

const tmuxFormat = quote('#{session_id}\t#{session_name}\t.');

async function dispatch(profile, body, { command, files }) {
    if (!body || typeof body !== 'object' || typeof body.action !== 'string')
        throw fail('action is required');
    const action = body.action;
    if (action === 'tmux.list' || action === 'tmux.create') {
        const script = action === 'tmux.create' ? 'tmux -u new-session -d -P -F ' + tmuxFormat :
            'export LC_ALL=C\n' +
            'if output=$(tmux -u list-sessions -F ' + tmuxFormat + ' 2>&1); then\n' +
            '    printf "%s\\n" "$output"\n' +
            'else\n' +
            '    case "$output" in\n' +
            "        'no server running on '*|'error connecting to '*'(No such file or directory)') ;;\n" +
            '        *) printf "%s\\n" "$output" >&2; exit 1 ;;\n' +
            '    esac\n' +
            'fi';
        const { output } = await command(profile, script);
        const items = output.split('\n').flatMap((line) => {
            const match = /^(\$[0-9]+)\t(.*)\t\.$/.exec(line);
            return match ? [{ id: match[1], name: match[2] }] : [];
        });
        return { items };
    }
    if (action.startsWith('dnconfig.'))
        return dnconfigOperation(profile, body, command);
    if (action.startsWith('ci.'))
        return ciOperation(profile, body, command);
    if (action.startsWith('cron.'))
        return cronOperation(profile, body, command);
    if (action.startsWith('ssh-host.'))
        return sshHostOperation(profile, body, command);
    if (action.startsWith('users.'))
        return usersOperation(profile, body, command);
    if (/^vm\.(config|cpu|memory|autostart|media|define|disk\.(resize|add|remove)|net\.(add|update|remove))$/.test(action))
        return vmHardwareOperation(profile, body, command);
    if (action.startsWith('systemd.') || action === 'journal.query')
        return systemdOperation(profile, body, command);
    if (['files.tree', 'files.size', 'files.mkdir', 'files.copy', 'files.move', 'files.rename', 'files.delete', 'files.mode', 'files.chmod', 'files.archive', 'files.extract'].includes(action))
        return fileOperation(profile, body, command);
    if (
        ['files.list', 'files.read', 'files.create', 'files.write'].includes(
            action,
        )
    )
        return files(profile, body);
    if (action === 'docker.list') {
        const { output } = await command(
            profile,
            `docker ps -a --no-trunc --format ${quote(CONTAINER_FORMAT)}`,
        );
        return {
            items: parseContainers(output).map((c) => {
                const args = { container: c.id };
                const active = ['running', 'paused', 'restarting'].includes(
                    c.state,
                );
                return {
                    id: c.id,
                    name: c.name,
                    composeDirectory: c.composeDirectory,
                    detail: [c.image, c.id.slice(0, 12), c.statusText].join(
                        ' · ',
                    ),
                    status: c.state,
                    tone: lifecycle(`${c.state} ${c.statusText}`),
                    actions: [
                        rowAction(
                            active ? 'Stop' : 'Start',
                            `docker.${active ? 'stop' : 'start'}`,
                            args,
                        ),
                        ...(c.state !== 'paused'
                            ? [rowAction('Restart', 'docker.restart', args)]
                            : []),
                        rowAction('Logs', 'docker.logs', args),
                    ],
                    project: c.project,
                    service: c.service,
                    image: c.image,
                    shortId: c.id.slice(0, 12),
                    state: c.state,
                    statusText: c.statusText,
                    created: c.created,
                    command: c.command,
                    ports: c.ports,
                };
            }),
        };
    }
    if (/^docker\.(start|stop|restart|pause|unpause|remove|logs)$/.test(action)) {
        const verb = action.split('.')[1],
            container = quote(name(body.container, 'container'));
        if (verb === 'logs') {
            return readDockerLogs(command, profile, `docker logs --tail ${lines(body.lines)} -- ${container}`);
        }
        return command(
            profile,
            `docker ${verb === 'remove' ? 'rm -f' : verb} -- ${container}`,
            120000,
        );
    }
    if (action === 'compose.list') {
        const { output } = await command(
            profile,
            `for dir in /opt/services/*; do [ -d "$dir" ] || continue; found=; for file in compose.yaml compose.yml docker-compose.yaml docker-compose.yml; do if [ -f "$dir/$file" ]; then found=$file; break; fi; done; [ -n "$found" ] || continue; states=$(cd -- "$dir" && docker compose ps -a --format '{{.Service}}={{.State}}' 2>/dev/null) || states=unknown; states=$(printf '%s' "$states" | tr '\\n' ','); over=; for file in compose.override.yaml compose.override.yml docker-compose.override.yaml docker-compose.override.yml; do if [ -f "$dir/$file" ]; then over=$file; break; fi; done; env=; [ -f "$dir/.env" ] && env=.env; printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "\${dir##*/}" "$found" "$states" "$over" "$env"; done`,
        );
        return {
            items: output
                .split('\n')
                .filter(Boolean)
                .map((line) => {
                    const [service, file, states = '', override = '', env = ''] = line.split('\t');
                    const summary = composeSummary(service, states);
                    const values = states === 'unknown'
                        ? [states]
                        : [...new Set(summary.containers.map(({ state }) => state))].sort();
                    const running = values.some(
                        (state) => state.toLowerCase() === 'running',
                    );
                    const status = values.length
                        ? values.join(', ')
                        : 'Not started';
                    const args = { service };
                    return {
                        ...summary,
                        id: service,
                        name: service,
                        detail: file,
                        configPath: file ? `/opt/services/${service}/${file}` : null,
                        // Only allowlisted names reach a path; anything else the shell printed is dropped.
                        overridePath: COMPOSE_OVERRIDES.includes(override) ? `/opt/services/${service}/${override}` : null,
                        envPath: env === '.env' ? `/opt/services/${service}/.env` : null,
                        status,
                        tone: values.some(
                            (state) => lifecycle(state) === 'warning',
                        )
                            ? 'warning'
                            : running
                              ? 'positive'
                              : 'neutral',
                        actions: safeName(service)
                            ? [
                                  rowAction('Status', 'compose.status', args),
                                  rowAction('Start', 'compose.start', args),
                                  rowAction('Stop', 'compose.stop', args),
                                  rowAction('Restart', 'compose.restart', args),
                                  rowAction('Renew', 'compose.renew', args, `Recreate containers and remove orphan containers in ${service}?`),
                                  rowAction('Build', 'compose.build', args),
                                  rowAction('Logs', 'compose.logs', args),
                              ]
                            : [],
                    };
                }),
        };
    }
    if (/^compose\.(status|start|stop|restart|renew|build|logs)$/.test(action)) {
        const service = quote(`/opt/services/${name(body.service, 'service')}`),
            verb = action.split('.')[1];
        if (verb === 'logs') {
            return readDockerLogs(command, profile, `cd -- ${service} && docker compose --ansi always logs --tail ${lines(body.lines)}`);
        }
        const args = {
            status: 'ps -a',
            start: 'up -d',
            stop: 'stop',
            restart: 'restart',
            renew: 'up -d --force-recreate --remove-orphans',
            build: 'build',
        };
        return command(
            profile,
            `cd -- ${service} && docker compose ${args[verb]}`,
            verb === 'build' ? 1800000 : 120000,
        );
    }
    if (action === 'vm.list') {
        const { output } = await command(
            profile,
            'export LC_ALL=C; domains=$(virsh list --all --name) || exit; printf \'%s\\n\' "$domains" | while IFS= read -r domain; do [ -n "$domain" ] || continue; state=$(virsh domstate --domain "$domain") || state=unknown; printf \'%s\\t%s\\n\' "$domain" "$state"; done',
        );
        return {
            items: output
                .split('\n')
                .filter(Boolean)
                .map((line) => {
                    const [domain, status = 'Unknown'] = line.split('\t');
                    const active = [
                        'running',
                        'blocked',
                        'paused',
                        'in shutdown',
                        'pmsuspended',
                    ].includes(status);
                    const args = { name: domain };
                    return {
                        id: domain,
                        name: domain,
                        detail: '',
                        status,
                        tone: lifecycle(status),
                        actions:
                            safeName(domain) && status !== 'unknown'
                                ? [
                                      rowAction(
                                          active ? 'Stop' : 'Start',
                                          `vm.${active ? 'stop' : 'start'}`,
                                          args,
                                      ),
                                      ...(status === 'running'
                                          ? [
                                                rowAction(
                                                    'Restart',
                                                    'vm.restart',
                                                    args,
                                                ),
                                            ]
                                          : []),
                                  ]
                                : [],
                    };
                }),
        };
    }
    if (action === 'vm.details') {
        const domain = quote(name(body.name));
        return command(profile, [
            'export LC_ALL=C',
            `virsh dominfo -- ${domain} || exit`,
            `printf '\\nDisks:\\n'; virsh domblklist --domain ${domain} --details 2>/dev/null || echo 'Disk configuration unavailable.'`,
            `printf '\\nDisk capacities:\\n'; virsh domblkinfo --domain ${domain} --all --human 2>/dev/null || echo 'Disk capacities unavailable.'`,
            `printf '\\nNetwork interfaces:\\n'; virsh domiflist --domain ${domain} 2>/dev/null || echo 'Network configuration unavailable.'`,
            ...['lease', 'agent', 'arp'].map((source) =>
                `printf '\\nIP addresses (${source}):\\n'; virsh domifaddr --domain ${domain} --source ${source} --full 2>/dev/null || echo 'Address source unavailable.'`),
            `printf '\\nUsage statistics:\\n'; virsh domstats --domain ${domain} --cpu-total --balloon --vcpu --block --interface 2>/dev/null || echo 'Statistics unavailable.'`,
        ].join('; '), 30000);
    }
    if (/^vm\.(start|stop|restart|reset|destroy)$/.test(action)) {
        const verb = { start: 'start', stop: 'shutdown', restart: 'reboot', reset: 'reset', destroy: 'destroy' }[
            action.split('.')[1]
        ];
        return command(
            profile,
            `virsh ${verb} -- ${quote(name(body.name))}`,
            120000,
        );
    }
    if (action === 'nginx.list') {
        const { output } = await command(profile, NGINX_LIST_SCRIPT);
        const items = nginxFiles(output).map(({ path, readPath }) => {
            const slash = path.lastIndexOf('/');
            const folder = path.slice(0, slash);
            const site = path.slice(slash + 1);
            const enabled = folder === '/etc/nginx/sites-enabled' ? true : folder === '/etc/nginx/sites-available' ? false : null;
            return { name: site, path, readPath, enabled, canToggle: enabled !== null && readPath === path && safeName(site) };
        });
        return { items };
    }
    if (action === 'nginx.templates') {
        // -L also enters linked directories; find itself stops at link loops.
        const { output } = await command(profile, `[ ! -d ${NGINX_TEMPLATES} ] || find -L ${NGINX_TEMPLATES} -type f -print0 | ${RESOLVE_FILES}`);
        return { items: nginxFiles(output).map((file) => ({ ...file, name: file.path.slice(NGINX_TEMPLATES.length + 1) })) };
    }
    if (action === 'nginx.log-files') {
        // Keep the configuration dump below the command transport's 1 MiB limit.
        const config = quote('nginx -T 2>/dev/null | head -c 786432');
        const script = `nginx -V 2>&1; printf '\\000'; if bash -o pipefail -c ${config}; then printf '\\000ok'; fi`;
        const { output } = await command(profile, script);
        const [version, configuration = '', status] = output.split('\0');
        const items = nginxLogFiles(version, configuration);
        const paths = items.map((item) => quote(item.path)).join(' ');
        const probe = `for path in ${paths}; do if [ -f "$path" ]; then printf '%s\\0' "$path"; fi; done`;
        const found = new Set((await command(profile, probe)).output.split('\0'));
        return { items: items.filter((item) => found.has(item.path)), configurationAvailable: status === 'ok' };
    }
    if (action === 'nginx.logs') {
        const log = nginxLogPath(body.path);
        const read = `[ -f ${log} ] || { echo 'The log file is unavailable.' >&2; exit 1; }; tail -n ${lines(body.lines)} -- ${log} | tail -c 524288`;
        return command(profile, `bash -o pipefail -c ${quote(read)}`);
    }
    if (action === 'nginx.log-clear') {
        // Empty in place: Nginx keeps the file open and appends to it.
        const log = nginxLogPath(body.path);
        return command(profile, `[ -f ${log} ] || { echo 'The log file is unavailable.' >&2; exit 1; }; truncate -s 0 -- ${log}`);
    }
    if (action === 'nginx.test')
        return command(profile, 'exec 9</etc/nginx; flock -x 9 && nginx -t');
    if (action === 'nginx.reload')
        return command(
            profile,
            'exec 9</etc/nginx; flock -x 9 && nginx -t && systemctl reload nginx',
        );
    if (action === 'nginx.ssl') {
        const domain = body.domain;
        if (
            typeof domain !== 'string' ||
            domain.length > 253 ||
            !/^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(
                domain,
            )
        )
            throw fail('Invalid domain');
        const site = name(body.name);
        if (['ca', 'certs', 'private'].includes(site))
            throw fail('Choose a site-specific certificate name');
        const cert = quote(`/etc/ssl/${site}/fullchain.pem`);
        const key = quote(`/etc/ssl/${site}/privkey.pem`);
        const script = `set -eu; umask 077; exec 9</etc/ssl; flock -x 9; ssl generate ${quote(site)} ${quote(domain)}; cert_key=$(openssl x509 -in ${cert} -pubkey -noout); file_key=$(openssl pkey -in ${key} -pubout); [ "$cert_key" = "$file_key" ] || { echo 'Certificate and private key do not match' >&2; exit 1; }; openssl x509 -in ${cert} -enddate -noout`;
        return command(profile, script, 120000);
    }
    if (action === 'nginx.create') {
        // Written disabled; the caller enables it so nginx -t and rollback stay in one place.
        const site = nginxSiteName(body.name);
        const config = nginxSiteConfig(body);
        const script = `set -eu; umask 022; exec 9</etc/nginx; flock -x 9; for f in /etc/nginx/sites-available/${site} /etc/nginx/sites-available/${site}.conf /etc/nginx/sites-enabled/${site} /etc/nginx/sites-enabled/${site}.conf; do [ ! -e "$f" ] && [ ! -L "$f" ] || { echo "Site ${site} already exists" >&2; exit 1; }; done; mkdir -p /etc/nginx/sites-available; set -C; cat > /etc/nginx/sites-available/${site}.conf`;
        await command(profile, script, 60000, config);
        return { name: `${site}.conf`, path: `/etc/nginx/sites-available/${site}.conf` };
    }
    if (action === 'nginx.enable' || action === 'nginx.disable') {
        const site = name(body.name);
        const from = `/etc/nginx/${action.endsWith('enable') ? 'sites-available' : 'sites-enabled'}/${site}`;
        const to = `/etc/nginx/${action.endsWith('enable') ? 'sites-enabled' : 'sites-available'}/${site}`;
        const script = `set -eu; exec 9</etc/nginx; flock -x 9; from=${quote(from)}; to=${quote(to)}; mkdir -p -- "$(dirname -- "$to")"; [ -f "$from" ] && [ ! -L "$from" ] || { echo 'Source site does not exist or is not a regular file' >&2; exit 1; }; [ ! -e "$to" ] && [ ! -L "$to" ] || { echo 'Destination site already exists' >&2; exit 1; }; mv -T -- "$from" "$to"; if nginx -t && systemctl reload nginx; then echo 'Nginx configuration updated'; else mv -T -- "$to" "$from"; nginx -t && systemctl reload nginx || echo 'Rollback reload failed' >&2; exit 1; fi`;
        return command(profile, script, 120000);
    }
    if (action === 'firewall.status') {
        const { output } = await command(
            profile,
            'LC_ALL=C ufw status numbered',
        );
        const summary = output.match(/^Status:\s*(.+)$/im)?.[1] ?? 'Unknown';
        const items = output.split('\n').flatMap((line) => {
            const match = line.trimEnd().match(/^\[\s*(\d+)\]\s+(.+)$/);
            if (!match) return [];
            const [, index, rule] = match;
            const columns = rule.match(/^(.*?)\s+(ALLOW|DENY|REJECT|LIMIT) (IN|OUT|FWD)\s+(.*)$/);
            const destination = columns?.[1] ?? rule;
            const status = columns ? `${columns[2]} ${columns[3]}` : 'Rule';
            return [
                {
                    id: index,
                    name: destination,
                    detail: columns?.[4] ?? '',
                    status,
                    tone: /\b(?:DENY|REJECT)\b/i.test(status)
                        ? 'warning'
                        : /^ALLOW\b/.test(status)
                          ? 'positive'
                          : 'neutral',
                    actions: [
                        rowAction('Edit', 'firewall.rule', { index: Number(index), rule }),
                        rowAction(
                            'Delete',
                            'firewall.delete',
                            { index: Number(index), rule },
                            `Delete rule ${rule}?`,
                        ),
                    ],
                },
            ];
        });
        return { items, summary: `UFW: ${summary}` };
    }
    if (['firewall.rule', 'firewall.edit'].includes(action) || (action === 'firewall.delete' && body.index !== undefined)) {
        const index = Number(body.index);
        if (
            !Number.isSafeInteger(index) ||
            index < 1 ||
            typeof body.rule !== 'string' ||
            !body.rule ||
            /[\0\r\n]/.test(body.rule)
        )
            throw fail('Invalid firewall rule');
        const lock = 'set -eu; export LC_ALL=C; exec 9</etc/ufw; flock -x 9;';
        if (action === 'firewall.delete') {
            const guard = `current=$(ufw status numbered); current=$(printf '%s\\n' "$current" | sed -n 's/^\\[ *${index}\\] *//p' | sed 's/[[:space:]]*$//'); [ "$current" = ${quote(body.rule)} ] || { echo 'Firewall rule changed; refresh and try again' >&2; exit 1; };`;
            return command(profile, `${lock} ${guard} ufw --force delete ${index}`);
        }
        const editor = `${lock} /usr/bin/python3 -I -c ${quote(UFW_RULE_EDITOR)} ${index} ${quote(body.rule)}`;
        if (action === 'firewall.rule') return JSON.parse((await command(profile, editor)).output);
        if ([body.previous, body.expression].some((value) => typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\0\r\n]/.test(value)))
            throw fail('Enter a single UFW rule.');
        return command(profile, `${editor} ${quote(body.previous)} ${quote(body.expression)}`);
    }
    if (action === 'firewall.export')
        return command(profile, `exec 9</etc/ufw; flock -x 9 && /usr/bin/python3 -I -c ${quote(UFW_RULE_EXPORT)}`);
    if (action === 'firewall.import') return command(profile, buildUfwImport(body.rule));
    if (action === 'firewall.allow') return command(profile, buildUfwRule(body));
    if (action === 'firewall.delete') {
        const port = Number(body.port);
        if (
            !Number.isInteger(port) ||
            port < 1 ||
            port > 65535 ||
            !['tcp', 'udp'].includes(body.protocol)
        )
            throw fail('Invalid port or protocol');
        return command(
            profile,
            `exec 9</etc/ufw; flock -x 9 && ufw --force delete allow ${port}/${body.protocol}`,
        );
    }
    if (action === 'host.tools')
        return { views: (await command(profile, TOOLS_SCRIPT)).output.split(/\s+/).filter(Boolean) };
    if (action === 'host.metrics')
        return parseMetrics(
            (await command(profile, `sh -c ${quote(METRICS_SCRIPT)}`)).output,
        );
    if (action === 'host.filesystems')
        return parseFilesystems(
            (await command(profile, 'LC_ALL=C df -hPT -l -x tmpfs -x devtmpfs -x squashfs', 5000)).output,
        );
    if (action === 'host.processes')
        return parseProcesses(
            (await command(profile, `sh -c ${quote(PROCESSES_SCRIPT)}`, 15000)).output,
        );
    if (action === 'host.services')
        return parseServices(
            (
                await command(
                    profile,
                    'systemctl list-units --type=service --all --no-legend --plain --no-pager 2>/dev/null || true',
                )
            ).output,
        );
    if (action === 'host.kill') {
        let line;
        try {
            line = killCommand(Number(body.pid), body.signal);
        } catch (error) {
            throw fail(error.message);
        }
        return command(profile, line);
    }
    if (action === 'service.restart' || action === 'service.start') {
        if (
            typeof body.name !== 'string' ||
            !/^[a-zA-Z0-9@._-]{1,128}$/.test(body.name)
        )
            throw fail('Invalid service name');
        return command(
            profile,
            `systemctl ${action.split('.')[1]} -- ${quote(body.name)}`,
            120000,
        );
    }
    if (action === 'docker.stats')
        return parseStats(
            (
                await command(
                    profile,
                    `docker stats --no-stream --no-trunc --format '{{json .}}' || exit $?; ids=$(docker ps --no-trunc -q); ${DOCKER_CPU_LIMITS} || true`,
                    60000,
                )
            ).output,
        );
    if (action === 'docker.inspect')
        return parseInspect(
            (
                await command(
                    profile,
                    `docker inspect --type container -- ${quote(name(body.container, 'container'))}`,
                )
            ).output,
        );
    if (action === 'docker.images')
        return parseImages(
            (
                await command(
                    profile,
                    `docker images --no-trunc --format ${quote(IMAGE_FORMAT)}; echo @@used; ids=$(docker ps -aq); [ -z "$ids" ] || docker inspect --type container --format '{{.Image}}' $ids`,
                )
            ).output,
        );
    if (action === 'docker.image.remove' || action === 'docker.image.pull') {
        if (
            typeof body.image !== 'string' ||
            !/^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]{0,254}$/.test(body.image)
        )
            throw fail('Invalid image');
        const pull = action.endsWith('pull');
        return command(
            profile,
            `docker ${pull ? 'pull' : 'rmi'} -- ${quote(body.image)}`,
            pull ? 600000 : 120000,
        );
    }
    if (action === 'docker.image.prune')
        return command(profile, 'docker image prune -f', 120000);
    if (action === 'docker.volumes')
        return parseVolumes(
            (
                await command(
                    profile,
                    `docker volume ls --format ${quote(VOLUME_FORMAT)}; echo @@used; docker ps -a --no-trunc --format '{{.Names}}\t{{.Mounts}}'`,
                )
            ).output,
        );
    if (action === 'docker.volume.remove')
        return command(
            profile,
            `docker volume rm -- ${quote(name(body.name, 'volume'))}`,
            120000,
        );
    if (action === 'docker.volume.prune')
        return command(profile, 'docker volume prune -f', 120000);
    if (action === 'docker.networks')
        return parseNetworks(
            (
                await command(
                    profile,
                    `docker network inspect --format ${quote(NETWORK_FORMAT)} $(docker network ls -q)`,
                )
            ).output,
        );
    if (action === 'docker.network.remove') {
        const network = name(body.name, 'network');
        if (['bridge', 'host', 'none'].includes(network))
            throw fail('Built-in networks cannot be removed');
        return command(profile, `docker network rm -- ${quote(network)}`, 120000);
    }
    if (action === 'firewall.listening')
        return parseListening(
            (await command(profile, 'ss -tulpnH 2>/dev/null || ss -tulpn 2>/dev/null || true'))
                .output,
        );
    throw fail('Unknown operation');
}

export const createOperator = (transport) => (profile, body) => dispatch(profile, body, transport);
