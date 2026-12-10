/* Contract: the native shell runs SSH against the selected host directly. */
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import {
    CONTAINER_FORMAT,
    IMAGE_FORMAT,
    NETWORK_FORMAT,
    VOLUME_FORMAT,
    composeSummary,
    parseContainers,
    parseImages,
    parseInspect,
    parseListening,
    parseMetrics,
    parseNetworks,
    parseProcesses,
    parseServices,
    parseStats,
    parseVolumes,
} from './host-parse.js';

export const native = isTauri();

export const hostFingerprint = (host, port) =>
    invoke('ssh_host_fingerprint', { host, port });

export const terminal = (profile, cols, rows, receive, vmName = null) => {
    const id = crypto.randomUUID();
    const events = new Channel(receive);
    return {
        start: () => invoke('ssh_start', { profile, id, cols, rows, events, vmName }),
        send: (input) => invoke('ssh_input', { id, input }),
        close: () => invoke('ssh_close', { id }),
    };
};

const command = async (profile, command, timeout = 30000) => ({
    output: await invoke('ssh_exec', {
        profile,
        command,
        seconds: timeout / 1000,
    }),
});
const fail = (message, statusCode = 400) =>
    Object.assign(new Error(message), { statusCode });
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

export async function operate(profile, body) {
    if (!body || typeof body !== 'object' || typeof body.action !== 'string')
        throw fail('action is required');
    const action = body.action;
    if (
        ['files.list', 'files.read', 'files.create', 'files.write'].includes(
            action,
        )
    )
        return invoke('ssh_files', { profile, request: body });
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
        return command(
            profile,
            verb === 'logs'
                ? `docker logs --tail ${lines(body.lines)} -- ${container}`
                : `docker ${verb === 'remove' ? 'rm -f' : verb} -- ${container}`,
            120000,
        );
    }
    if (action === 'compose.list') {
        const { output } = await command(
            profile,
            `for dir in /opt/services/*; do [ -d "$dir" ] || continue; found=; for file in compose.yaml compose.yml docker-compose.yaml docker-compose.yml; do if [ -f "$dir/$file" ]; then found=$file; break; fi; done; [ -n "$found" ] || continue; states=$(cd -- "$dir" && docker compose ps -a --format '{{.State}}' 2>/dev/null) || states=unknown; states=$(printf '%s' "$states" | tr '\\n' ','); printf '%s\\t%s\\t%s\\n' "\${dir##*/}" "$found" "$states"; done`,
        );
        return {
            items: output
                .split('\n')
                .filter(Boolean)
                .map((line) => {
                    const [service, file, states = ''] = line.split('\t');
                    const values = [
                        ...new Set(states.split(',').filter(Boolean)),
                    ].sort();
                    const running = values.some(
                        (state) => state.toLowerCase() === 'running',
                    );
                    const status = values.length
                        ? values.join(', ')
                        : 'Not started';
                    const args = { service };
                    return {
                        ...composeSummary(service, states),
                        id: service,
                        name: service,
                        detail: file,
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
                                  rowAction('Logs', 'compose.logs', args),
                              ]
                            : [],
                    };
                }),
        };
    }
    if (/^compose\.(status|start|stop|restart|logs)$/.test(action)) {
        const service = quote(`/opt/services/${name(body.service, 'service')}`),
            verb = action.split('.')[1];
        const args = {
            status: 'ps -a',
            start: 'up -d',
            stop: 'stop',
            restart: 'restart',
            logs: `logs --no-color --tail ${lines(body.lines)}`,
        };
        return command(
            profile,
            `cd -- ${service} && docker compose ${args[verb]}`,
            120000,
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
        return command(profile, `export LC_ALL=C; virsh dominfo -- ${domain} && printf '\nUsage statistics:\n' && virsh domstats --domain ${domain} --cpu-total --balloon --vcpu --block --interface`, 30000);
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
    if (action === 'nginx.list')
        return command(
            profile,
            'for d in /etc/nginx/sites-enabled /etc/nginx/sites-available; do [ ! -d "$d" ] || find "$d" -maxdepth 1 \\( -type f -o -type l \\) -name \'*.conf\' -printf \'%h/%f\\n\'; done | sort',
        );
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
    if (action === 'nginx.enable' || action === 'nginx.disable') {
        const site = name(body.name).replace(/\.conf$/, '') + '.conf';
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
            const columns = rule.split(/\s{2,}/);
            return [
                {
                    id: index,
                    name: columns[0],
                    detail: columns.slice(2).join(' · '),
                    status: columns[1] ?? 'Rule',
                    tone: /\b(?:DENY|REJECT)\b/i.test(columns[1] ?? '')
                        ? 'warning'
                        : /^ALLOW\b/.test(columns[1] ?? '')
                          ? 'positive'
                          : 'neutral',
                    actions: [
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
    if (action === 'firewall.allow' || action === 'firewall.delete') {
        if (action === 'firewall.delete' && body.index !== undefined) {
            const index = Number(body.index);
            if (
                !Number.isSafeInteger(index) ||
                index < 1 ||
                typeof body.rule !== 'string' ||
                !body.rule ||
                /[\r\n]/.test(body.rule)
            )
                throw fail('Invalid firewall rule');
            return command(
                profile,
                `set -eu; export LC_ALL=C; exec 9</etc/ufw; flock -x 9; current=$(ufw status numbered); current=$(printf '%s\\n' "$current" | sed -n 's/^\\[ *${index}\\] *//p' | sed 's/[[:space:]]*$//'); [ "$current" = ${quote(body.rule)} ] || { echo 'Firewall rule changed; refresh and try again' >&2; exit 1; }; ufw --force delete ${index}`,
            );
        }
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
            `exec 9</etc/ufw; flock -x 9 && ufw ${action.endsWith('delete') ? '--force delete allow' : 'allow'} ${port}/${body.protocol}`,
        );
    }
    if (action === 'host.metrics')
        return parseMetrics(
            (await command(profile, `sh -c ${quote(METRICS_SCRIPT)}`)).output,
        );
    if (action === 'host.processes')
        return parseProcesses(
            (
                await command(
                    profile,
                    'ps -eo pid=,user=,pcpu=,pmem=,args= --sort=-pcpu 2>/dev/null || ps -eo pid=,user=,pcpu=,pmem=,args= 2>/dev/null || ps -o pid,user,pcpu,args 2>/dev/null || true',
                )
            ).output,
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
        const pid = Number(body.pid);
        if (!Number.isSafeInteger(pid) || pid < 1) throw fail('Invalid pid');
        return command(profile, `kill -TERM ${pid}`);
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
                    "docker stats --no-stream --no-trunc --format '{{json .}}'",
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
