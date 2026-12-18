/* Contract: detect the ci tool (config-ci) and list, create, enable/disable its webhook hook files on the connected host. */
const MAIN = '/etc/webhook.conf';
const DIR = '/etc/webhook.d';
// The webhook unit loads only /etc/webhook.d/*.json, so a .json.disabled file is off.
const DISABLED = '.json.disabled';
const fileName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
// Same rule as `ci` uses for service names, so the default hook can deploy /opt/services/<name>.
export const ciHookName = /^[a-z0-9]+([._-][a-z0-9]+)*$/;
const fail = (message) => Object.assign(new Error(message), { statusCode: 400 });
const restart = 'systemctl restart webhook && echo "webhook restarted"';

export const ciHookTemplate = (name) => `${JSON.stringify([{
    id: name,
    'execute-command': '/usr/local/bin/ci',
    'pass-arguments-to-command': [{ source: 'string', name }],
    'trigger-rule': {
        match: {
            type: 'value',
            value: 'Bearer {{ getenv `WEBHOOK_TOKEN` }}',
            parameter: { source: 'header', name: 'Authorization' },
        },
    },
    'trigger-rule-mismatch-http-response-code': 403,
}], null, 2)}\n`;

/* Output of the list script: service state, then path/content pairs, all NUL-separated. */
export function parseHookFiles(output) {
    const [service = '', ...rest] = output.split('\0');
    const files = [];
    for (let i = 0; i + 1 < rest.length; i += 2) {
        const [path, content] = [rest[i], rest[i + 1]];
        const base = path.slice(path.lastIndexOf('/') + 1);
        const main = path === MAIN;
        const enabled = main || !base.endsWith(DISABLED);
        let hooks = [];
        let error = null;
        try {
            const parsed = JSON.parse(content);
            if (!Array.isArray(parsed)) throw new Error('not a list of hooks');
            hooks = parsed.map((hook) => ({ id: String(hook?.id ?? '?'), command: String(hook?.['execute-command'] ?? '') }));
        } catch (cause) {
            error = `Invalid JSON: ${cause.message}`;
        }
        files.push({ path, main, enabled, name: main ? base : base.replace(/\.json(\.disabled)?$/, ''), hooks, error });
    }
    return { service: service.trim() || 'unknown', files };
}

export async function ciOperation(profile, body, command) {
    const action = body.action.slice('ci.'.length);
    if (action === 'probe') {
        const { output } = await command(profile,
            `if [ -x /usr/local/bin/ci ] && [ -f ${MAIN} ] && command -v webhook >/dev/null; then printf installed; fi`);
        return { available: output.trim() === 'installed' };
    }
    if (action === 'list') {
        const { output } = await command(profile, `printf '%s\\0' "$(systemctl is-active webhook 2>/dev/null)";
            for f in ${MAIN} ${DIR}/*.json ${DIR}/*${DISABLED}; do
                [ -f "$f" ] && printf '%s\\0%s\\0' "$f" "$(head -c 262144 -- "$f")";
            done; true`);
        return parseHookFiles(output);
    }
    if (action === 'restart') return command(profile, restart, 60000);
    if (action === 'enable' || action === 'disable') {
        if (typeof body.name !== 'string' || !fileName.test(body.name)) throw fail('Invalid hook file');
        const on = `${DIR}/${body.name}.json`;
        const off = `${DIR}/${body.name}${DISABLED}`;
        const [from, to] = action === 'enable' ? [off, on] : [on, off];
        return command(profile, `set -e; [ -f '${from}' ] && [ ! -e '${to}' ] || { echo 'Hook file is missing or already ${action}d' >&2; exit 1; };
            mv -T -- '${from}' '${to}'; ${restart}`, 60000);
    }
    if (action === 'create') {
        if (typeof body.name !== 'string' || !ciHookName.test(body.name) || body.name.length > 100) throw fail('Use a lowercase service name such as my-app');
        const file = `${DIR}/${body.name}.json`;
        return command(profile, `set -eu; umask 022; mkdir -p -- '${DIR}';
            [ ! -e '${DIR}/${body.name}${DISABLED}' ] || { echo 'A disabled hook file with this name exists' >&2; exit 1; };
            set -C; cat > '${file}' || { echo 'The hook file already exists' >&2; exit 1; }; ${restart}`, 60000, ciHookTemplate(body.name));
    }
    throw fail('Unknown ci action');
}
