/* Contract: parse, validate and rewrite the connected user's crontab and system cron files; lines we do not own are preserved verbatim. */

export const DISABLED_MARKER = '#controlnow-disabled ';
const KEYWORDS = new Set(['@reboot', '@yearly', '@annually', '@monthly', '@weekly', '@daily', '@midnight', '@hourly']);
const FIELD = /^[0-9a-zA-Z*,/\-?]+$/;
const ENV_LINE = /^[A-Za-z_][A-Za-z0-9_]*\s*=/;
const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const pad = (n) => String(n).padStart(2, '0');

// Split "<schedule> <rest>"; returns null for comments, env lines and anything that is not a schedule.
const splitSchedule = (text) => {
    if (ENV_LINE.test(text)) return null;
    const keyword = /^(@\S+)\s+(\S.*)$/.exec(text);
    if (keyword) return KEYWORDS.has(keyword[1]) ? { schedule: keyword[1], rest: keyword[2] } : null;
    const match = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(\S.*)$/.exec(text);
    if (!match) return null;
    const schedule = match[1].split(/\s+/).join(' ');
    return schedule.split(' ').every((part) => FIELD.test(part)) ? { schedule, rest: match[2] } : null;
};

export const describeSchedule = (schedule) => {
    const fixed = { '@reboot': 'At reboot', '@yearly': 'Every year', '@annually': 'Every year', '@monthly': 'Every month', '@weekly': 'Every week', '@daily': 'Every day at 00:00', '@midnight': 'Every day at 00:00', '@hourly': 'Every hour' };
    if (fixed[schedule]) return fixed[schedule];
    const [min, hour, dom, mon, dow] = schedule.split(' ');
    if (dom !== '*' || mon !== '*' || dow !== '*') return '';
    const step = /^\*\/(\d+)$/.exec(min);
    if (step && hour === '*') return `Every ${step[1]} minutes`;
    if (min === '*' && hour === '*') return 'Every minute';
    if (/^\d+$/.test(min) && hour === '*') return min === '0' ? 'Every hour' : `Every hour at minute ${min}`;
    if (/^\d+$/.test(min) && /^\d+$/.test(hour)) return `Every day at ${pad(hour)}:${pad(min)}`;
    return '';
};

const parseLine = (raw) => {
    const enabled = !raw.startsWith(DISABLED_MARKER);
    const parsed = splitSchedule(enabled ? raw.trim() : raw.slice(DISABLED_MARKER.length).trim());
    return parsed && { enabled, ...parsed };
};

export const parseCrontab = (text) => text.split(/\r?\n/).flatMap((raw, index) => {
    const parsed = parseLine(raw);
    return parsed ? [{ index, raw, enabled: parsed.enabled, schedule: parsed.schedule, command: parsed.rest, hint: describeSchedule(parsed.schedule) }] : [];
});

export const validateEntry = ({ schedule, command }) => {
    if (typeof schedule !== 'string' || typeof command !== 'string') throw invalid('Enter a schedule and a command.');
    const clean = schedule.trim().split(/\s+/).join(' ');
    const ok = KEYWORDS.has(clean) || (clean.split(' ').length === 5 && clean.split(' ').every((part) => FIELD.test(part)));
    if (!ok) throw invalid('Schedule must be five fields (for example */5 * * * *) or a keyword such as @daily.');
    if (/[\0\r\n]/.test(command) || !command.trim()) throw invalid('Command must be a single non-empty line.');
    return { schedule: clean, command: command.trim() };
};

export const formatEntry = ({ schedule, command, enabled = true }) => `${enabled ? '' : DISABLED_MARKER}${schedule} ${command}`;

// change: {index, raw, remove?, toggle?, entry?}; index null appends. raw guards against a concurrently edited crontab.
export const applyChange = (text, change) => {
    const lines = text === '' ? [] : text.replace(/\n$/, '').split(/\r?\n/);
    if (change.index == null) lines.push(formatEntry(change.entry));
    else {
        if (lines[change.index] !== change.raw) throw invalid('The crontab changed on the host. Refresh and try again.');
        const [current] = parseCrontab(change.raw);
        if (!current) throw invalid('That line is no longer a cron job.');
        if (change.remove) lines.splice(change.index, 1);
        else lines[change.index] = formatEntry({ ...current, ...change.entry, enabled: change.toggle ? !current.enabled : current.enabled });
    }
    return lines.length ? `${lines.join('\n')}\n` : '';
};

// System lines carry a user between the schedule and the command.
const parseSystemLine = (raw) => {
    const parsed = parseLine(raw);
    const user = parsed && /^(\S+)\s+(\S.*)$/.exec(parsed.rest);
    return user ? { raw, enabled: parsed.enabled, schedule: parsed.schedule, user: user[1], command: user[2], hint: describeSchedule(parsed.schedule) } : null;
};

export const parseSystemCron = (output) => {
    let file = '';
    let index = 0;
    return output.split(/\r?\n/).flatMap((line) => {
        if (line.startsWith('@@')) { file = line.slice(2); index = 0; return []; }
        const job = parseSystemLine(line);
        const at = index++;
        return job ? [{ file, index: at, ...job }] : [];
    });
};

const READ = 'out=$(crontab -l 2>&1); st=$?; case "$out" in *"no crontab"*) exit 0;; esac; printf "%s\\n" "$out"; exit $st';
// The closing @@ keeps the command transport from trimming the last job's trailing whitespace.
const SYSTEM = 'for f in /etc/crontab /etc/cron.d/*; do [ -f "$f" ] && [ -r "$f" ] && { printf "@@%s\\n" "$f"; cat "$f"; echo; }; done 2>/dev/null; echo @@';
const readCrontab = async (run) => (await run(READ)).output.replace(/\n$/, '');
const writeCrontab = (run, text) => run(`printf %s ${quote(btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join('')))} | base64 -d | crontab -`);

// Verifies and replaces one line on the host so every other byte of the file survives.
const changeSystemCron = async (run, body) => {
    const { file, index, raw } = body;
    if (body.action === 'cron.delete') throw invalid('System cron jobs cannot be deleted.');
    if (typeof file !== 'string' || !/^\/etc\/(crontab|cron\.d\/[^/\0\r\n]+)$/.test(file) || /\/\.\.?$/.test(file)) throw invalid('Invalid cron file.');
    const job = Number.isInteger(index) && index >= 0 && typeof raw === 'string' && !/[\0\r\n]/.test(raw) && parseSystemLine(raw);
    if (!job) throw invalid('Invalid cron job.');
    let line;
    if (body.action === 'cron.toggle') line = job.enabled ? DISABLED_MARKER + raw : raw.slice(DISABLED_MARKER.length);
    else {
        const entry = validateEntry(body);
        if (typeof body.user !== 'string' || !/^[a-z_][a-z0-9_.-]*\$?$/i.test(body.user)) throw invalid('Enter a valid user name.');
        line = formatEntry({ schedule: entry.schedule, command: `${body.user} ${entry.command}`, enabled: job.enabled });
    }
    const n = index + 1;
    await run(`set -eu; f=$(readlink -e -- ${quote(file)}); [ "$(sed -n '${n}p' -- "$f")" = ${quote(raw)} ] || { echo 'The cron file changed on the host. Refresh and try again.' >&2; exit 1; }; t=$(mktemp -- "\${f%/*}/.controlnow-cron.XXXXXXXX"); trap 'rm -f -- "$t"' EXIT; cp -a -- "$f" "$t"; { head -n ${n - 1} -- "$f"; printf '%s\\n' ${quote(line)}; tail -n +${n + 1} -- "$f"; } > "$t"; mv -fT -- "$t" "$f"`);
    return { ok: true };
};

export const cronOperation = async (profile, body, command) => {
    const run = (script, timeout) => command(profile, script, timeout);
    switch (body.action) {
        case 'cron.list': {
            const [user, system] = await Promise.all([readCrontab(run), run(SYSTEM)]);
            return { items: parseCrontab(user), system: parseSystemCron(system.output) };
        }
        case 'cron.save':
        case 'cron.toggle':
        case 'cron.delete': {
            if (body.file != null) return changeSystemCron(run, body);
            const index = body.index ?? null;
            if (index !== null && !Number.isInteger(index)) throw invalid('Invalid cron job.');
            const entry = body.action === 'cron.save' ? validateEntry(body) : undefined;
            const text = applyChange(await readCrontab(run), { index, raw: body.raw, entry, toggle: body.action === 'cron.toggle', remove: body.action === 'cron.delete' });
            await writeCrontab(run, text);
            return { ok: true };
        }
        default:
            throw invalid('Unknown cron operation.');
    }
};
