/* Contract: validate advanced UFW rule fields and build the quoted `ufw` command. */
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const fail = (message) => Object.assign(new Error(message), { statusCode: 400 });
const ACTIONS = ['allow', 'deny', 'reject', 'limit'];

const ipv4 = (value) => {
    const parts = value.split('.');
    return parts.length === 4 && parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
};
const ipv6 = (value) => {
    if (!/^[0-9a-fA-F:.]+$/.test(value) || !value.includes(':') || value.split('::').length > 2) return false;
    let groups = value.split(':');
    const tail = groups[groups.length - 1];
    let count = 0;
    if (tail.includes('.')) {
        if (!ipv4(tail)) return false;
        groups = groups.slice(0, -1);
        count = 2;
    }
    const compressed = value.includes('::');
    const parts = groups.filter((group) => group !== '');
    if (!parts.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group))) return false;
    count += parts.length;
    if (!compressed && (count !== 8 || groups.includes(''))) return false;
    return compressed ? count < 8 : true;
};
const address = (value, label) => {
    if (value === undefined || value === null || value === '') return 'any';
    if (typeof value !== 'string') throw fail(`Invalid ${label} address`);
    if (value === 'any') return value;
    const [host, prefix, ...rest] = value.split('/');
    const v6 = ipv6(host);
    const ok = (v6 || ipv4(host)) && !rest.length &&
        (prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (v6 ? 128 : 32)));
    if (!ok) throw fail(`Invalid ${label} address`);
    return value;
};
const portOne = (text) => /^[1-9]\d{0,4}$/.test(text) && Number(text) <= 65535;
const ports = (value, label, protocol) => {
    if (value === undefined || value === null || value === '') return '';
    const text = String(value);
    if (portOne(text)) return text;
    // ufw only accepts ranges and lists together with an explicit tcp/udp protocol.
    const items = text.split(',');
    const valid = items.length <= 15 && items.every((item) => {
        const range = item.split(':');
        return range.length <= 2 && range.every(portOne) && (range.length === 1 || Number(range[0]) < Number(range[1]));
    });
    if (!valid) throw fail(`Invalid ${label} port`);
    if (!['tcp', 'udp'].includes(protocol)) throw fail('Port ranges and lists need protocol tcp or udp');
    return text;
};

export const buildUfwRule = (body) => {
    const action = body.action_type ?? 'allow';
    const protocol = body.protocol || 'any';
    if (!ACTIONS.includes(action)) throw fail('Invalid action');
    if (!['any', 'tcp', 'udp'].includes(protocol)) throw fail('Invalid protocol');
    const from = address(body.from, 'from');
    const to = address(body.to, 'to');
    const fromPort = ports(body.from_port, 'from', protocol);
    const toPort = ports(body.to_port, 'to', protocol);
    const parts = ['ufw', action];
    if (protocol !== 'any') parts.push('proto', protocol);
    parts.push('from', from);
    if (fromPort) parts.push('port', fromPort);
    parts.push('to', to);
    if (toPort) parts.push('port', toPort);
    return `exec 9</etc/ufw; flock -x 9 && ${parts.map((part) => quote(part)).join(' ')}`;
};

/* Split one exported line into words; understands the single quotes shlex.quote emits (including `'"'"'`) plus double quotes. */
const words = (line) => {
    const out = [];
    let word = null;
    let mark = null;
    for (const char of line) {
        if (mark) {
            if (char === mark) mark = null;
            else word += char;
        } else if (char === "'" || char === '"') {
            mark = char;
            word ??= '';
        } else if (/\s/.test(char)) {
            if (word !== null) out.push(word);
            word = null;
        } else if (char === '\\') {
            throw fail('Backslashes are not supported');
        } else word = (word ?? '') + char;
    }
    if (mark) throw fail('Unbalanced quote');
    if (word !== null) out.push(word);
    return out;
};

/* Validate one import line (an exported `ufw` expression) and return its arguments. */
export const parseUfwImportLine = (line) => {
    if (typeof line !== 'string' || line.length > 4096 || /[\0-\x08\x0b-\x1f\x7f]/.test(line)) throw fail('Invalid rule line');
    const args = words(line);
    const rest = args[0] === 'route' ? args.slice(1) : args;
    if (!ACTIONS.includes(rest[0])) throw fail('Only allow, deny, reject, limit or route rules can be imported');
    if (args.some((arg) => arg.startsWith('-'))) throw fail('Options are not allowed');
    return args;
};

/* Split file text into { line, args } rules or { line, error } rejects; blank and # lines are dropped. */
export const parseUfwImport = (text) =>
    String(text).split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).map((line) => {
        try {
            return { line, args: parseUfwImportLine(line) };
        } catch (error) {
            return { line, error: error.message };
        }
    });

export const buildUfwImport = (line) =>
    `exec 9</etc/ufw; flock -x 9 && ufw ${parseUfwImportLine(line).map(quote).join(' ')}`;
