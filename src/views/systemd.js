/* Contract: searchable systemd inventory and journal for the active host. */
import './systemd.css';
import { ansiColors, parseAnsi } from '../ansi.js';
import { icon } from '../icons.js';
import { groupJournal, systemdEditCommand } from '../systemd-operations.js';
import { btn, el, empty, ib, makeTable, pill, tr } from './kit.js';

const PRIORITIES = ['Emergency', 'Alert', 'Critical', 'Error', 'Warning', 'Notice', 'Info', 'Debug'];
const UNIT_ACTIONS = [
    ['start', 'Start', 'play'],
    ['stop', 'Stop', 'square'],
    ['restart', 'Restart', 'rotate-cw'],
    ['reload', 'Reload', 'refresh-cw'],
    ['enable', 'Enable', 'check'],
    ['disable', 'Disable', 'ban'],
];
const PERIODS = [
    ['', 'All time'], ['15m', 'Last 15 minutes'], ['1h', 'Last hour'], ['24h', 'Last 24 hours'], ['7d', 'Last 7 days'],
];
const columns = [
    { label: 'Unit', w: 'minmax(220px, 1fr)', m: true },
    { label: 'Type', w: '85px' },
    { label: 'Active', w: '115px', m: true },
    { label: 'Startup', w: '120px' },
];
const lower = (text) => text.toLowerCase();
const messageOf = (error) => error?.message ?? String(error);
const errorMessage = () => el('p', { class: 'v-err', role: 'alert', hidden: true });
const report = (node, text = '') => {
    node.textContent = text;
    node.hidden = !text;
};
const searchInput = (placeholder, attrs = {}) =>
    el('input', { type: 'search', placeholder, 'aria-label': placeholder, autocomplete: 'off', ...attrs });
const select = (label, choices) => el('select', { class: 'systemd-select', 'aria-label': label },
    ...choices.map(([value, text]) => el('option', { value, text })));
const toggleDisabled = (buttons, state) => buttons.forEach((button) => { button.disabled = state; });

export const mountSystemdView = (root, ctx) => {
    root.classList.add('v-view', 'v-systemd');
    let items = [];
    let generation = 0;
    let loaded = false;
    let loading = false;
    let sheet = null;

    const search = searchInput('Search units', { 'data-systemd-search': '' });
    const type = select('Unit type', [['', 'All unit types']]);
    const refresh = ib('refresh-cw', 'Refresh units');
    const daemonReload = btn('rotate-cw', 'Daemon reload');
    const journal = btn('scroll-text', 'Journal');
    const error = errorMessage();
    const count = el('span', { class: 'dim', role: 'status' });
    const table = makeTable(columns, 470);
    const header = table.tl.firstElementChild;
    const body = el('div', { class: 'card' });
    const searchLabel = el('label', { class: 'search' }, icon('search'), search);
    root.append(el('div', { class: 'page' },
        el('div', { class: 'systemd-toolbar' }, searchLabel, type, refresh, daemonReload, journal),
        error, count, body,
    ));

    const matches = (unit, query) =>
        [unit.name, unit.description, unit.fileState, unit.active, unit.sub]
            .filter(Boolean).some((value) => lower(value).includes(query));

    const render = () => {
        const query = lower(search.value.trim());
        const units = items.filter((unit) => (!type.value || type.value === unit.name.split('.').at(-1)) && matches(unit, query));
        count.textContent = loading ? 'Loading units…' : loaded ? `${units.length} of ${items.length} units` : '';
        if (!units.length) {
            table.tl.replaceChildren(header);
            const text = loading ? 'Loading systemd units…' : loaded ? 'No matching units' : 'No units to display';
            body.replaceChildren(empty('list-checks', text));
            return;
        }
        table.tl.replaceChildren(header, ...units.map((unit) => {
            const details = el('button', { type: 'button', class: 'systemd-unit-link', 'aria-label': `Manage ${unit.name}` },
                el('b', { class: 'mono', text: unit.name }),
                unit.description && el('small', { text: unit.description }));
            details.addEventListener('click', () => openUnit(unit));
            return tr([
                details,
                el('span', { class: 'dim', text: unit.name.split('.').at(-1) }),
                pill(unit.active === 'failed' ? 'bad' : unit.active === 'active' ? 'ok' : '', unit.active ?? '—'),
                el('span', { class: 'mono', text: unit.fileState ?? '—' }),
            ], columns);
        }));
        body.replaceChildren(table.root);
    };

    const load = async () => {
        if (loading) return;
        const current = generation;
        loading = true;
        refresh.disabled = true;
        report(error);
        render();
        try {
            const result = await ctx.operate({ action: 'systemd.list' });
            if (current !== generation) return;
            items = result.items;
            loaded = true;
            const previous = type.value;
            const types = [...new Set(items.map((unit) => unit.name.split('.').at(-1)))].sort();
            type.replaceChildren(el('option', { value: '', text: 'All unit types' }),
                ...types.map((value) => el('option', { value, text: value })));
            type.value = types.includes(previous) ? previous : '';
        } catch (cause) {
            if (current === generation) report(error, messageOf(cause));
        } finally {
            if (current === generation) {
                loading = false;
                refresh.disabled = false;
                render();
            }
        }
    };

    const openUnit = (unit) => {
        const current = generation;
        const actionError = errorMessage();
        const buttonRow = el('div', { class: 'systemd-toolbar' });
        const files = el('div', { class: 'systemd-files' }, el('p', { class: 'dim', text: 'Loading unit files…' }));
        const heading = el('div', { class: 'systemd-unit-state' },
            el('p', { text: `Active state: ${[unit.active, unit.sub].filter(Boolean).join(' · ') || 'Unknown'}` }),
            el('p', { text: `Startup: ${unit.fileState ?? 'Unknown'}` }));
        const body = el('div', { class: 'v-view v-systemd systemd-detail' },
            heading, buttonRow, actionError,
            el('section', { class: 'systemd-files' }, el('h3', { text: 'Unit files' }), files),
        );
        const opened = ctx.ui.openSheet({ title: unit.name, subtitle: unit.description, icon: 'list-checks', body });
        sheet = opened;
        opened.element.addEventListener('close', () => { if (sheet === opened) sheet = null; });
        const active = () => current === generation && opened.element.open;
        const buttons = UNIT_ACTIONS.map(([verb, label, icon]) => {
            const button = btn(icon, label, {}, verb === 'stop' ? 'dng' : '');
            button.addEventListener('click', async () => {
                if (['disable', 'stop', 'restart'].includes(verb) && !(await ctx.ui.confirmAction({
                    title: `${label} ${unit.name}?`, confirmLabel: label, danger: verb !== 'restart',
                }))) return;
                if (!active()) return;
                toggleDisabled(buttons, true);
                report(actionError);
                try {
                    await ctx.operate({ action: 'systemd.unit', name: unit.name, verb });
                    if (current !== generation) return;
                    ctx.ui.toast(`${label} completed for ${unit.name}.`);
                    opened.close();
                    await load();
                } catch (cause) {
                    if (active()) report(actionError, messageOf(cause));
                } finally {
                    toggleDisabled(buttons, false);
                }
            });
            return button;
        });
        const logs = btn('scroll-text', 'View journal');
        logs.addEventListener('click', () => {
            opened.close();
            ctx.openJournal(unit.name);
        });
        buttonRow.append(...buttons, logs);

        const override = btn('square-terminal', 'Edit override in terminal');
        override.addEventListener('click', () => {
            opened.close();
            ctx.runInTerminal(systemdEditCommand(unit.name));
        });
        const listFiles = async () => {
            try {
                const { paths, needsReload } = await ctx.operate({ action: 'systemd.files', name: unit.name });
                if (!active()) return;
                files.replaceChildren(
                    needsReload && el('p', { class: 'dim', text: 'This unit has changes on disk. Run daemon reload to apply them.' }),
                    ...paths.map((path) => {
                        const edit = btn('pencil', path, { title: path }, 'systemd-file');
                        edit.addEventListener('click', () => ctx.openFile(path, edit));
                        return edit;
                    }),
                    !paths.length && el('p', { class: 'dim', text: 'No backing unit files found.' }),
                    override,
                );
            } catch (cause) {
                if (active()) files.replaceChildren(el('p', { role: 'alert', text: messageOf(cause) }), override);
            }
        };
        listFiles();
    };

    refresh.addEventListener('click', load);
    search.addEventListener('input', render);
    type.addEventListener('change', render);
    journal.addEventListener('click', () => ctx.openJournal(''));
    daemonReload.addEventListener('click', async () => {
        const current = generation;
        daemonReload.disabled = true;
        report(error);
        try {
            await ctx.operate({ action: 'systemd.daemon-reload' });
            if (current === generation) {
                ctx.ui.toast('systemd configuration reloaded.');
                await load();
            }
        } catch (cause) {
            if (current === generation) report(error, messageOf(cause));
        } finally {
            if (current === generation) daemonReload.disabled = false;
        }
    });
    return {
        show: load,
        reset: () => {
            generation += 1;
            items = [];
            loaded = false;
            loading = false;
            refresh.disabled = false;
            daemonReload.disabled = false;
            search.value = '';
            type.replaceChildren(el('option', { value: '', text: 'All unit types' }));
            report(error);
            sheet?.close();
            render();
        },
    };
};

export const mountJournalView = (root, ctx) => {
    root.classList.add('v-view', 'v-systemd', 'v-journal');
    const unit = searchInput('Unit name (optional)', { spellcheck: 'false' });
    const text = searchInput('Search journal messages', { 'data-journal-search': '', maxlength: 256 });
    const period = select('Journal time range', PERIODS);
    const priority = select('Journal priority', [['', 'Any priority'], ...PRIORITIES.map((label, level) => [String(level), level ? `${label} or higher` : label])]);
    const boot = el('input', { type: 'checkbox' });
    const apply = btn('search', 'Search', { type: 'submit' }, 'pri');
    const refresh = ib('refresh-cw', 'Refresh journal');
    const older = btn('arrow-down', 'Load older', { hidden: true });
    const error = errorMessage();
    const status = el('span', { class: 'dim', role: 'status' });
    const results = el('ol', { class: 'card journal-results', 'aria-label': 'Journal entries', hidden: true });
    const form = el('form', { class: 'systemd-toolbar' },
        el('label', { class: 'search' }, icon('search'), text), el('label', { class: 'search' }, unit),
        period, priority, el('label', { class: 'systemd-check' }, boot, 'Current boot'), apply, refresh,
    );
    root.append(el('div', { class: 'page' }, form, error, status, results, el('div', {}, older)));
    let job = 0;
    let visible = false;
    let criteria = null;
    let nextCursor = null;
    let shown = 0;
    let last = null;
    const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

    const messageNodes = (message) => {
        const nodes = parseAnsi(message).map((segment) => {
            const { color, background } = ansiColors(segment);
            const classes = ['bold', 'dim', 'italic', 'underline', 'strike']
                .filter((name) => segment[name] && !(name === 'dim' && background)).map((name) => `ansi-${name}`);
            if (!color && !background && !classes.length) return segment.text;
            const span = el('span', { class: classes.join(' '), text: segment.text });
            if (color) span.style.color = color;
            if (background) span.style.backgroundColor = background;
            return span;
        });
        return nodes.length ? nodes : ['—'];
    };
    const addMessages = (pre, items) => items.forEach((item) =>
        pre.append(...(pre.hasChildNodes() ? ['\n'] : []), ...messageNodes(item.message)));

    const row = ({ key, items }) => {
        const [item] = items;
        const level = PRIORITIES[Number(item.priority)];
        const source = [item.unit, item.source && `${item.source}${item.pid ? `[${item.pid}]` : ''}`].filter(Boolean).join(' · ');
        const date = item.timestamp && new Date(item.timestamp);
        const time = date && Number.isFinite(date.getTime()) && el('time', { datetime: date.toISOString(), text: dateFormat.format(date) });
        const pre = el('pre', { class: 'journal-message' });
        addMessages(pre, items);
        last = { key, pre };
        return el('li', { class: 'journal-row' },
            el('div', { class: 'journal-meta' }, time,
                item.priority && level && pill(Number(item.priority) <= 3 ? 'bad' : Number(item.priority) === 4 ? 'warn' : '', level),
                source && el('span', { class: 'mono', text: source })),
            pre,
        );
    };

    const load = async (append = false) => {
        const current = ++job;
        if (!append) {
            criteria = { unit: unit.value.trim(), text: text.value, period: period.value, priority: priority.value, currentBoot: boot.checked };
            shown = 0;
            last = null;
            nextCursor = null;
            results.replaceChildren();
            results.hidden = true;
        }
        older.disabled = true;
        refresh.disabled = true;
        report(error);
        status.textContent = 'Loading journal entries…';
        try {
            const data = await ctx.operate({ action: 'journal.query', ...criteria, ...(append && { cursor: nextCursor }) });
            if (current !== job) return;
            const groups = groupJournal(data.items, last?.key);
            if (groups[0]?.continues) addMessages(last.pre, groups.shift().items);
            results.append(...groups.map(row));
            shown += data.items.length;
            nextCursor = data.nextCursor;
            results.hidden = !shown;
            status.textContent = shown ? `${shown} ${shown === 1 ? 'entry' : 'entries'}` : 'No matching journal entries';
        } catch (cause) {
            if (current !== job) return;
            status.textContent = shown ? `${shown} entries` : '';
            report(error, messageOf(cause));
        } finally {
            if (current === job) {
                older.hidden = !nextCursor;
                older.disabled = false;
                refresh.disabled = false;
            }
        }
    };
    form.addEventListener('submit', (event) => {
        event.preventDefault();
        load();
    });
    refresh.addEventListener('click', () => load());
    older.addEventListener('click', () => load(true));
    return {
        show: () => {
            visible = true;
            load();
        },
        hide: () => { visible = false; },
        setUnit: (name) => {
            unit.value = name;
            text.value = '';
            priority.value = '';
            period.value = '';
            boot.checked = false;
            if (visible) load();
        },
        reset: () => {
            job += 1;
            shown = 0;
            last = null;
            nextCursor = null;
            criteria = null;
            form.reset();
            report(error);
            status.textContent = '';
            older.hidden = true;
            refresh.disabled = false;
            results.replaceChildren();
            results.hidden = true;
        },
    };
};
