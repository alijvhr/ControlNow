/* Contract: pure helpers (formatting, rates, filtering, grouping) shared by the host and docker views; no DOM access. */

export const POLL_MS = 3000;
/* Retained samples per window at the poll interval. */
export const WINDOWS = { '2m': 40, '10m': 200, '1h': 1200 };
export const MAX_SAMPLES = WINDOWS['1h'];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const fmtBytes = (n) => {
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i += 1;
    }
    const digits = i === 0 ? 0 : v >= 100 ? 0 : v >= 10 ? 1 : 2;
    return `${v.toFixed(digits)} ${units[i]}`;
};
export const fmtRate = (n) => (Number.isFinite(n) ? `${fmtBytes(n)}/s` : '—');
export const fmtPercent = (n, digits = 1) => (Number.isFinite(n) ? `${n.toFixed(digits)}%` : '—');

export const fmtDuration = (seconds) => {
    if (!Number.isFinite(seconds) || seconds < 0) return '—';
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m`;
};

/* Numbers are epoch seconds (or ms); strings from the docker CLI pass through untouched. */
export const fmtAge = (value, now = Date.now()) => {
    /* docker CreatedAt: '2026-11-01 10:00:00 +0000 UTC' */
    const created = typeof value === 'string' && value.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d{2})(\d{2})/);
    if (created) value = Date.parse(`${created[1]}T${created[2]}${created[3]}:${created[4]}`);
    if (typeof value !== 'number' || !Number.isFinite(value)) return value ? String(value) : '—';
    const ms = value > 1e11 ? value : value * 1000;
    return `${fmtDuration(Math.max(0, (now - ms) / 1000))} ago`;
};
export const fmtSize = (value) => (typeof value === 'number' ? fmtBytes(value) : value ? String(value) : '—');

/* CPU % from two raw {total, idle} jiffy snapshots. */
export const cpuPercent = (prev, cur) => {
    if (!prev || !cur) return null;
    const total = cur.total - prev.total;
    const idle = cur.idle - prev.idle;
    if (!(total > 0)) return null;
    return clamp(((total - idle) / total) * 100, 0, 100);
};

/* Bytes/second between two byte counters; counter resets clamp to 0. */
export const rate = (prev, cur, seconds) => {
    if (typeof prev !== 'number' || typeof cur !== 'number' || !(seconds > 0)) return null;
    return Math.max(0, (cur - prev) / seconds);
};

export const pushSample = (list, value, max = MAX_SAMPLES) => {
    list.push(value);
    if (list.length > max) list.splice(0, list.length - max);
    return list;
};
export const lastN = (list, key) => list.slice(-(WINDOWS[key] ?? WINDOWS['2m']));
export const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
export const peak = (list) => list.reduce((a, b) => Math.max(a, b), 0);
export const percentOf = (used, total) => (total > 0 ? clamp((used / total) * 100, 0, 100) : 0);

/* ---- containers ---- */
const exitCode = (c) => /Exited \((-?\d+)\)/.exec(c.statusText ?? '')?.[1];

/* '' neutral, otherwise ok | warn | bad. */
export const containerTone = (c) => {
    const text = c.statusText ?? '';
    if (c.state === 'running') {
        if (/unhealthy/.test(text)) return 'bad';
        if (/starting/.test(text)) return 'warn';
        return 'ok';
    }
    if (c.state === 'restarting') return 'bad';
    if (c.state === 'paused') return 'warn';
    if (c.state === 'exited') return exitCode(c) === '0' || exitCode(c) === undefined ? '' : 'bad';
    if (c.state === 'dead') return 'bad';
    return '';
};
export const isIssue = (c) => containerTone(c) === 'bad';
export const stateLabel = (c) => (/unhealthy/.test(c.statusText ?? '') && c.state === 'running' ? 'unhealthy' : c.state);

export const containerCounts = (list) => ({
    running: list.filter((c) => c.state === 'running').length,
    issues: list.filter(isIssue).length,
    stopped: list.filter((c) => c.state !== 'running' && !isIssue(c)).length,
});

/* chip: all | running | issues | stopped | standalone | proj:<name> */
export const filterContainers = (list, { chip = 'all', query = '' } = {}) => {
    const q = query.trim().toLowerCase();
    return list.filter((c) => {
        const chipOk =
            chip === 'all' ||
            (chip === 'running' && c.state === 'running') ||
            (chip === 'issues' && isIssue(c)) ||
            (chip === 'stopped' && c.state !== 'running') ||
            (chip === 'standalone' && !c.project) ||
            (chip.startsWith('proj:') && c.project === chip.slice(5));
        if (!chipOk) return false;
        return !q || [c.name, c.image, c.id, c.shortId, c.project].some((v) => (v ?? '').toLowerCase().includes(q));
    });
};

/* One chip per compose project; containers outside any project are grouped under Standalone. */
export const projectChips = (list) => {
    const counts = new Map();
    let standalone = 0;
    list.forEach((c) => (c.project ? counts.set(c.project, (counts.get(c.project) ?? 0) + 1) : (standalone += 1)));
    const chips = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => ({ key: `proj:${name}`, label: name, count }));
    if (counts.size && standalone) chips.push({ key: 'standalone', label: 'Standalone', count: standalone });
    return chips;
};

export const portLabel = (p) => (p.host ? `${p.host}→${p.container}/${p.protocol ?? 'tcp'}` : `${p.container}/${p.protocol ?? 'tcp'}`);
/* docker reports each published port for IPv4 and IPv6; show it once. */
export const dedupePorts = (ports = []) => {
    const seen = new Set();
    return ports.filter((p) => !seen.has(portLabel(p)) && seen.add(portLabel(p)));
};

export const looksSecret = (key) => /pass|secret|token|key|credential|auth|private|cert|dsn|salt/i.test(key ?? '');
export const logClass = (line) => (/\b(error|fatal|panic|exception|fail(ed)?)\b/i.test(line) ? 'e' : /\bwarn(ing)?\b/i.test(line) ? 'w' : '');
export const isValidImageRef = (v) => /^[a-zA-Z0-9][\w.\-/:@]*$/.test(v ?? '');
