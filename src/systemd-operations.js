/* Contract: build systemd and journal commands from typed, validated inputs. */

const SYSTEMCTL = 'LC_ALL=C SYSTEMD_COLORS=0 systemctl --no-pager --no-ask-password';
const JOURNAL_FIELDS = 'MESSAGE,PRIORITY,_SYSTEMD_UNIT,UNIT,SYSLOG_IDENTIFIER,_COMM,_PID';
const JOURNAL_PAGE_SIZE = 30;
const PERIODS = { '15m': 900, '1h': 3600, '24h': 86400, '7d': 604800 };
const VERBS = new Set(['enable', 'disable', 'stop', 'start', 'reload', 'restart']);
const UNIT_NAME = /^(?:[a-zA-Z0-9:_.@-]|\\x[0-9a-fA-F]{2})+\.[a-z]+$/;
const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const regexLiteral = (value) => value.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&');
const splitLines = (output) => output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

const unitName = (value) => {
    if (typeof value !== 'string' || value.length > 255 || !UNIT_NAME.test(value))
        throw invalid('Enter a complete systemd unit name, such as nginx.service.');
    return value;
};

const unitList = async (run) => {
    const [installed, loaded] = await Promise.all([
        run(`${SYSTEMCTL} list-unit-files --no-legend --plain`),
        run(`${SYSTEMCTL} list-units --all --no-legend --plain --full`),
    ]);
    const units = new Map();
    for (const line of splitLines(installed.output)) {
        const [name, fileState] = line.split(/\s+/);
        if (UNIT_NAME.test(name)) units.set(name, { name, fileState });
    }
    for (const line of splitLines(loaded.output)) {
        const normalized = line.replace(/^[●*×]\s+/, '');
        const [name, load, active, sub, ...description] = normalized.split(/\s+/);
        if (!UNIT_NAME.test(name) || !sub) continue;
        units.set(name, { ...units.get(name), name, load, active, sub, description: description.join(' ') });
    }
    return { items: [...units.values()].sort((a, b) => a.name.localeCompare(b.name)) };
};

const systemdPath = (path) => path.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
const resolveSourceFiles = async (command, name) => {
    const quotedName = quote(name);
    if (/@\.[a-z]+$/.test(name)) {
        // systemctl show requires an instance, whereas systemctl cat accepts templates.
        const { output } = await command(`${SYSTEMCTL} cat -- ${quotedName}`);
        const unitQuoted = regexLiteral(name);
        const heading = new RegExp(`^# (/[^\\r\\n]+/(?:${unitQuoted}|${unitQuoted}\\.d/[^/]+\\.conf))$`, 'gm');
        return { paths: [...new Set([...output.matchAll(heading)].map((match) => match[1]))] };
    }
    const { output } = await command(`${SYSTEMCTL} show --property=FragmentPath,DropInPaths,NeedDaemonReload -- ${quotedName}`);
    const properties = Object.fromEntries(splitLines(output).map((line) => {
        const separator = line.indexOf('=');
        return [line.slice(0, separator), line.slice(separator + 1)];
    }));
    const paths = [properties.FragmentPath, ...(properties.DropInPaths ?? '').split(' ').map(systemdPath)];
    return { paths: [...new Set(paths.filter((path) => path?.startsWith('/') && path !== '/dev/null'))], needsReload: properties.NeedDaemonReload === 'yes' };
};

const journalField = (value) => {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value) || !value.length) return '';
    if (value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255))
        return new TextDecoder().decode(Uint8Array.from(value));
    return value.map(journalField).filter(Boolean).join('\n');
};

const queryJournal = async (run, body) => {
    const { unit, period, priority, text, cursor, currentBoot } = body;
    const options = ['--no-pager', '--quiet', '--output=json', `--output-fields=${JOURNAL_FIELDS}`, '--reverse', `--lines=${JOURNAL_PAGE_SIZE + 1}`];
    let start = '';
    let script = '';
    if (period != null && period !== '' && (typeof period !== 'string' || !Object.hasOwn(PERIODS, period)))
        throw invalid('Invalid journal time range.');
    if (unit != null && unit !== '') options.push(`--unit=${quote(unitName(unit))}`);
    if (priority != null && priority !== '') {
        if (typeof priority !== 'string' || !/^[0-7]$/.test(priority)) throw invalid('Invalid journal priority.');
        options.push(`--priority=${priority}`);
    }
    if (text != null && text !== '') {
        if (typeof text !== 'string' || text.length > 256 || /[\0\r\n]/.test(text)) throw invalid('Invalid journal search text.');
        options.push(`--grep=${quote(regexLiteral(text))}`, '--case-sensitive=no');
    }
    if (cursor != null) {
        const match = typeof cursor === 'string' && /^(?:(\d{1,10})\|)?([a-zA-Z0-9=;_-]{1,512})$/.exec(cursor);
        if (!match || Boolean(match[1]) !== Boolean(period)) throw invalid('Invalid journal cursor.');
        start = match[1] ?? '';
        options.push(`--after-cursor=${quote(match[2])}`);
    } else if (period) {
        // Preserve the host's first-page cutoff. journalctl separates --since from --after-cursor.
        script = `now=$(date +%s) || exit; since=$((now - ${PERIODS[period]})); printf '@@since=%s\\n' "$since"; `;
        options.push('--since="@$since"');
    }
    if (currentBoot === true) options.push('--boot=0');
    // journalctl --grep exits with status 1 and no output if there are no matches.
    const { output } = await run(
        `${script}result=$(LC_ALL=C journalctl ${options.join(' ')} 2>&1); status=$?; [ "$status" -eq 1 ] && [ -z "$result" ] && exit 0; printf '%s\\n' "$result"; exit "$status"`,
        60000,
    );
    const lines = splitLines(output);
    if (script && lines[0]?.startsWith('@@since=')) start = lines.shift().slice(8);
    const entries = lines.map((line) => JSON.parse(line))
        .filter((entry) => !start || Number(entry.__REALTIME_TIMESTAMP) >= Number(start) * 1e6);
    const items = entries.slice(0, JOURNAL_PAGE_SIZE).map((entry) => ({
        timestamp: Math.floor(Number(entry.__REALTIME_TIMESTAMP) / 1000) || null,
        unit: journalField(entry._SYSTEMD_UNIT) || journalField(entry.UNIT),
        source: journalField(entry.SYSLOG_IDENTIFIER) || journalField(entry._COMM),
        pid: journalField(entry._PID),
        priority: journalField(entry.PRIORITY),
        message: entry.MESSAGE === null ? '[Message exceeds the journal output limit]' : journalField(entry.MESSAGE),
    }));
    const next = entries.length > JOURNAL_PAGE_SIZE && entries[JOURNAL_PAGE_SIZE - 1].__CURSOR;
    return { items, nextCursor: next ? (start ? `${start}|${next}` : next) : null };
};

// Entries that would show the same header (time to the second, priority, unit, source[pid]).
const journalKey = (item) => JSON.stringify([
    item.timestamp && Math.floor(item.timestamp / 1000), item.priority, item.unit, item.source, item.source && item.pid,
]);

// Groups adjacent entries; `continues` marks a first group that belongs to the row keyed `lastKey`.
export const groupJournal = (items, lastKey = null) => {
    const groups = [];
    for (const item of items) {
        const key = journalKey(item);
        const group = groups.at(-1);
        if (group?.key === key) group.items.push(item);
        else groups.push({ key, continues: !group && key === lastKey, items: [item] });
    }
    return groups;
};

export const systemdOperation = async (profile, body, command) => {
    const run = (script, timeout) => command(profile, script, timeout);
    switch (body.action) {
        case 'journal.query':
            return queryJournal(run, body);
        case 'systemd.list':
            return unitList(run);
        case 'systemd.files':
            return resolveSourceFiles(run, unitName(body.name));
        case 'systemd.daemon-reload':
            return run(`${SYSTEMCTL} daemon-reload`, 120000);
        case 'systemd.unit':
            if (!VERBS.has(body.verb)) throw invalid('Unknown systemd unit action.');
            return run(`${SYSTEMCTL} ${body.verb} -- ${quote(unitName(body.name))}`, 120000);
        default:
            throw invalid('Unknown systemd operation.');
    }
};

export const systemdEditCommand = (name) => `systemctl edit -- ${quote(unitName(name))}`;
