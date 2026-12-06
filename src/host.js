/* Contract: the native shell runs SSH against the selected host directly. */
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';

export const native = isTauri();

export const terminal = (profile, cols, rows, receive) => {
    const id = crypto.randomUUID();
    const events = new Channel(receive);
    return {
        start: () => invoke('ssh_start', { profile, id, cols, rows, events }),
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

export async function operate(profile, body) {
    if (!body || typeof body !== 'object' || typeof body.action !== 'string')
        throw fail('action is required');
    const action = body.action;
    if (['files.list', 'files.read', 'files.write'].includes(action))
        return invoke('ssh_files', { profile, request: body });
    if (action === 'docker.list')
        return command(
            profile,
            "docker ps -a --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}'",
        );
    if (/^docker\.(start|stop|restart|logs)$/.test(action)) {
        const verb = action.split('.')[1],
            container = quote(name(body.container, 'container'));
        return command(
            profile,
            verb === 'logs'
                ? `docker logs --tail ${lines(body.lines)} -- ${container}`
                : `docker ${verb} -- ${container}`,
            120000,
        );
    }
    if (action === 'compose.list')
        return command(
            profile,
            "find /opt/services -mindepth 2 -maxdepth 2 -type f \\( -name compose.yaml -o -name compose.yml -o -name docker-compose.yml -o -name docker-compose.yaml \\) -printf '%h\\n' | sort -u",
        );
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
    if (action === 'vm.list') return command(profile, 'virsh list --all');
    if (/^vm\.(start|stop|restart)$/.test(action)) {
        const verb = { start: 'start', stop: 'shutdown', restart: 'reboot' }[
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
    if (action === 'firewall.status')
        return command(profile, 'ufw status numbered');
    if (action === 'firewall.allow' || action === 'firewall.delete') {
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
            `ufw ${action.endsWith('delete') ? '--force delete allow' : 'allow'} ${port}/${body.protocol}`,
        );
    }
    throw fail('Unknown operation');
}
