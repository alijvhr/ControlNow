/* Contract: resolve static Nginx log destinations from nginx -V and nginx -T output. */

const configTokens = /#.*|[{};]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:\\[\s\S]|[^\s#{};'"\\])+/g;
const unquote = (value) => value.replace(/^(["'])([\s\S]*)\1$/, '$2');
const buildOption = (version, name) => {
    const pattern = new RegExp(`(?:^|\\s)--${name}=("[^"]*"|'[^']*'|\\S+)`);
    return unquote(pattern.exec(version)?.[1] ?? '');
};

export function nginxLogFiles(version, config) {
    const prefix = buildOption(version, 'prefix') || '/usr/local/nginx';
    const result = new Map();
    const add = (type, target) => {
        if (!target || /^(?:off$|stderr$|syslog:|memory:)/.test(target) || /[$\u0000-\u001f]/.test(target)) return;
        const path = target.startsWith('/') ? target : `${prefix.replace(/\/$/, '')}/${target}`;
        const item = result.get(path) ?? { path, types: [] };
        if (!item.types.includes(type)) item.types.push(type);
        result.set(path, item);
    };

    let directive = [];
    for (const [token] of config.matchAll(configTokens)) {
        if (token.startsWith('#')) continue;
        if (token === ';') {
            const [command, target] = directive;
            if (target && (command === 'access_log' || command === 'error_log')) {
                const path = unquote(target).replace(/\\(["'\\])/g, '$1');
                add(command === 'access_log' ? 'Access' : 'Error', path);
            }
        }
        if (token === ';' || token === '{' || token === '}') directive = [];
        else if (directive.length < 2) directive.push(token);
    }

    add('Access', buildOption(version, 'http-log-path') || 'logs/access.log');
    add('Error', buildOption(version, 'error-log-path') || 'logs/error.log');
    add('Access', '/var/log/nginx/access.log');
    add('Error', '/var/log/nginx/error.log');
    return [...result.values()];
}
