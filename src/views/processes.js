/* Contract: Task manager screen. mountProcessesView(root, ctx) lists host processes (polled while shown, pausable) with a summary strip, search filter, sortable columns (sort kept per viewer in localStorage), Kill / Force kill on each row and in a details sheet. Returns { show, hide, reset }. */
import './systemd.css';
import './views.css';
import './processes.css';
import { icon } from '../icons.js';
import { bar, btn, el, empty, ib, makeTable, poller, tr } from './kit.js';
import { fmtBytes, fmtPercent, fmtRate } from './metrics.js';

const STORE = 'controlnow.processes.sort';
const LIMIT = 50;
// [label, value, first direction]
const SORTS = {
    cpu: ['CPU', (p) => p.cpu ?? -1, -1], ram: ['RAM', (p) => p.rss, -1], net: ['Network', (p) => (p.rx ?? 0) + (p.tx ?? 0), -1],
    io: ['Disk IO', (p) => (p.read ?? 0) + (p.write ?? 0), -1], pid: ['PID', (p) => p.pid, 1], command: ['Command', (p) => p.command.toLowerCase(), 1],
};
const cols = [
    { label: 'PID', w: '', key: 'pid' }, { label: 'CPU', key: 'cpu' }, { label: 'RAM', key: 'ram' },
    { label: 'Network', key: 'net', cls: 'c-net' }, { label: 'Disk IO', key: 'io', cls: 'c-io' }, { label: 'Command', key: 'command', m: true }, { label: '', m: true },
];
const rate2 = (a, b) => (a == null ? '—' : `${fmtRate(a)} / ${fmtRate(b)}`);
const pct = (p) => `${Number(p.memory).toFixed(1)}%`;
const ram = (p) => (p.rss ? `${fmtBytes(p.rss)} · ${pct(p)}` : pct(p));
const KILLS = [['TERM', 'Kill', 'x', false], ['KILL', 'Force kill', 'ban', true]];

const loadSort = () => {
    try {
        const { key, dir } = JSON.parse(localStorage.getItem(STORE));
        if (SORTS[key] && (dir === 1 || dir === -1)) return { key, dir };
    } catch { /* storage unavailable or empty */ }
    return { key: 'cpu', dir: -1 };
};
const saveSort = (sort) => {
    try {
        localStorage.setItem(STORE, JSON.stringify(sort));
    } catch { /* storage unavailable */ }
};

export const mountProcessesView = (root, ctx) => {
    root.classList.add('v-view', 'v-systemd', 'v-processes');
    let epoch = 0;
    let procs = [];
    let loaded = false;
    let paused = false;
    let showAll = false;
    const sort = loadSort();
    const query = el('input', { type: 'search', placeholder: 'Filter by command, PID or user', 'aria-label': 'Filter processes', autocomplete: 'off' });
    const sortSel = el('select', { class: 'systemd-select', 'aria-label': 'Sort processes by' },
        ...Object.entries(SORTS).map(([value, [text]]) => el('option', { value, text: `Sort: ${text}` })));
    const dirBtn = ib('chevron-down', 'Toggle sort direction');
    const pause = ib('pause', 'Pause auto-refresh');
    const refresh = ib('refresh-cw', 'Refresh processes');
    const error = el('p', { class: 'v-err', role: 'alert', hidden: true });
    const summary = el('div', { class: 'proc-sum' });
    const count = el('span', { class: 'dim', role: 'status' });
    const more = btn('chevron-down', 'Show all');
    const body = el('div', { class: 'card' });
    root.append(el('div', { class: 'page' },
        el('div', { class: 'proc-bar' }, el('label', { class: 'search' }, icon('search'), query), sortSel, dirBtn, pause, refresh),
        summary, el('div', { class: 'proc-meta' }, count, more), error, body,
        el('p', { class: 'dim', text: 'CPU usage is relative to the container’s capacity when available, or to one logical CPU.' })));

    const stat = (label, value) => el('div', {}, el('small', { text: label }), el('b', { text: value }));
    const renderSummary = () => {
        const cpu = procs.reduce((sum, p) => sum + (p.cpu ?? 0), 0);
        const rss = procs.reduce((sum, p) => sum + (p.rss || 0), 0);
        const mem = procs.reduce((sum, p) => sum + (Number(p.memory) || 0), 0);
        summary.replaceChildren(stat('Processes', String(procs.length)), stat('CPU', fmtPercent(cpu, 1)), stat('RAM', `${fmtBytes(rss)} · ${mem.toFixed(1)}%`));
    };

    const setSort = (key) => {
        if (sort.key === key) sort.dir = -sort.dir;
        else Object.assign(sort, { key, dir: SORTS[key][2] });
        saveSort(sort);
        render();
    };

    const header = (tl) => {
        tl.setAttribute('role', 'table');
        const row = tl.firstElementChild;
        row.setAttribute('role', 'row');
        [...row.children].forEach((cell, i) => {
            const col = cols[i];
            cell.setAttribute('role', 'columnheader');
            if (col.cls) cell.classList.add(col.cls);
            if (!col.key) return;
            const on = sort.key === col.key;
            if (on) cell.setAttribute('aria-sort', sort.dir === 1 ? 'ascending' : 'descending');
            const b = el('button', { type: 'button', class: 'proc-sort', title: `Sort by ${col.label}` }, col.label, on ? icon(sort.dir === 1 ? 'chevron-up' : 'chevron-down') : null);
            b.addEventListener('click', () => setSort(col.key));
            cell.replaceChildren(b);
        });
    };

    const render = () => {
        sortSel.value = sort.key;
        dirBtn.replaceChildren(icon(sort.dir === 1 ? 'chevron-up' : 'chevron-down'));
        renderSummary();
        const q = query.value.trim().toLowerCase();
        const value = SORTS[sort.key][1];
        const list = procs
            .filter((p) => !q || `${p.pid} ${p.user} ${p.command}`.toLowerCase().includes(q))
            .sort((a, b) => (value(a) < value(b) ? -sort.dir : value(a) > value(b) ? sort.dir : 0));
        const shown = showAll ? list : list.slice(0, LIMIT);
        count.textContent = procs.length ? `${shown.length === list.length ? list.length : `${shown.length} of ${list.length}`} ${q ? `matching (${procs.length} total)` : 'processes'}` : '';
        more.hidden = list.length <= LIMIT;
        more.lastChild.textContent = showAll ? `Show top ${LIMIT}` : `Show all (${list.length})`;
        if (!list.length) return body.replaceChildren(empty('cpu', loaded ? (procs.length ? 'No processes match the filter' : 'No processes found') : 'Loading processes…'));
        const { root: table, tl } = makeTable(cols.map((c) => ({ label: c.label, w: '', m: c.m })));
        header(tl);
        shown.forEach((p) => {
            const link = el('button', { type: 'button', class: 'systemd-unit-link', 'aria-label': `Details of process ${p.pid}`, title: p.command },
                el('span', { class: 'mono', text: p.command }),
                el('small', { class: 'proc-sub', text: `${p.pid} · CPU ${fmtPercent(p.cpu, 1)} · RAM ${ram(p)}` }));
            link.addEventListener('click', () => openProcess(p));
            const quick = el('div', { class: 'ra' }, ...KILLS.map((k) => {
                const button = ib(k[2], `${k[1]} process ${p.pid}`, {}, 'dng');
                button.addEventListener('click', () => kill(p, k).catch((cause) => ctx.ui.toast(cause?.message ?? String(cause))));
                return button;
            }));
            const row = tr([
                el('span', { class: 'mono', text: String(p.pid) }),
                el('div', { class: 'mt' }, el('span', { text: fmtPercent(p.cpu, 2) }), p.cpu == null ? null : bar(Math.min(100, p.cpu))),
                el('span', { class: 'proc-cell', text: ram(p), title: ram(p) }),
                el('span', { class: 'proc-cell', text: p.rx == null ? '—' : rate2(p.rx, p.tx) }),
                el('span', { class: 'proc-cell', text: rate2(p.read, p.write) }),
                link, quick,
            ], cols);
            row.setAttribute('role', 'row');
            [...row.children].forEach((cell, i) => cols[i].cls && cell.classList.add(cols[i].cls));
            tl.append(row);
        });
        body.replaceChildren(table);
    };

    const load = async (background = true) => {
        const e = epoch;
        try {
            const result = await ctx.operate({ action: 'host.processes' }, { background });
            if (e !== epoch) return;
            procs = result?.items ?? [];
            loaded = true;
            error.hidden = true;
        } catch (cause) {
            if (e !== epoch) return;
            error.textContent = `Could not load processes: ${cause?.message ?? cause}`;
            error.hidden = false;
        }
        render();
    };
    const loop = poller(() => load(), 5000);

    const kill = async (p, [signal, label]) => {
        if (!(await ctx.ui.confirmAction({ title: `${label} process ${p.pid}?`, message: `${p.command}\n\nSends SIG${signal}.`, confirmLabel: label, danger: true }))) return false;
        try {
            await ctx.operate({ action: 'host.kill', pid: p.pid, signal });
            ctx.ui.toast(`Sent SIG${signal} to ${p.pid}`);
        } finally {
            load();
        }
        return true;
    };

    const openProcess = (p) => {
        const row = (label, value) => el('p', {}, el('b', { text: `${label}: ` }), el('span', { class: 'mono', text: String(value) }));
        const details = el('div', { class: 'v-view v-systemd systemd-detail' },
            row('PID', p.pid), row('User', p.user), row('Command', p.command), row('Container', p.container || '—'),
            p.cpuLimit ? row(`CPU (container capacity of ${Number(p.cpuLimit.toFixed(3))} ${p.cpuLimit === 1 ? 'CPU' : 'CPUs'})`, fmtPercent(p.cpu, 2)) : null,
            row('CPU (one logical CPU = 100%)', fmtPercent(p.cpuPerCore, 2)), row('RAM', ram(p)),
            row('Disk IO read / write', rate2(p.read, p.write)), row('Network rx / tx', rate2(p.rx, p.tx)),
            el('p', { class: 'dim', text: p.rx == null ? 'Network is not available for host processes (they share the host interfaces).' : 'Network is the traffic of the whole container namespace.' }));
        ctx.ui.openSheet({
            title: `Process ${p.pid}`, subtitle: p.user, icon: 'cpu', body: details,
            actions: KILLS.map((k) => ({ label: k[1], icon: k[2], danger: true, primary: k[3], onClick: () => kill(p, k) })),
        });
    };

    const setPaused = (value) => {
        paused = value;
        pause.replaceChildren(icon(paused ? 'play' : 'pause'));
        const title = paused ? 'Resume auto-refresh' : 'Pause auto-refresh';
        pause.title = title;
        pause.setAttribute('aria-label', title);
        pause.setAttribute('aria-pressed', String(paused));
        if (paused) loop.stop();
        else loop.start();
    };

    query.addEventListener('input', render);
    sortSel.addEventListener('change', () => setSort(sortSel.value));
    dirBtn.addEventListener('click', () => setSort(sort.key));
    more.addEventListener('click', () => {
        showAll = !showAll;
        render();
    });
    pause.addEventListener('click', () => setPaused(!paused));
    refresh.addEventListener('click', () => load(false));
    render();
    return {
        show: () => {
            ctx.setPageActions([]);
            if (!paused) loop.start();
        },
        hide: () => loop.stop(),
        reset: () => {
            epoch += 1;
            procs = [];
            loaded = false;
            error.hidden = true;
            render();
        },
    };
};
