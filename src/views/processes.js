/* Contract: Task manager screen. mountProcessesView(root, ctx) lists host processes (polled while shown); a row opens a details sheet with Kill / Force kill. Returns { show, hide, reset }. */
import './systemd.css';
import './views.css';
import { bar, btn, el, empty, ib, makeTable, poller, tr } from './kit.js';
import { fmtBytes, fmtPercent, fmtRate } from './metrics.js';

const SORTS = {
    cpu: ['CPU', (p) => p.cpu ?? -1], ram: ['RAM', (p) => p.rss], net: ['Network', (p) => (p.rx ?? 0) + (p.tx ?? 0)],
    io: ['Disk IO', (p) => (p.read ?? 0) + (p.write ?? 0)], pid: ['PID', (p) => p.pid],
};
const cols = [
    { label: 'PID', w: '58px' }, { label: 'CPU', w: '76px' }, { label: 'RAM', w: '70px' }, { label: 'Command', w: 'minmax(0,1fr)', m: true },
];
const rate2 = (a, b) => (a == null ? '—' : `${fmtRate(a)} / ${fmtRate(b)}`);
const ram = (p) => (p.rss ? `${fmtBytes(p.rss)} · ${Number(p.memory).toFixed(1)}%` : `${Number(p.memory).toFixed(1)}%`);
const KILLS = [['TERM', 'Kill', 'x', false], ['KILL', 'Force kill', 'ban', true]];

export const mountProcessesView = (root, ctx) => {
    root.classList.add('v-view', 'v-systemd');
    let epoch = 0;
    let procs = [];
    let loaded = false;
    const sort = el('select', { class: 'systemd-select', 'aria-label': 'Sort processes by' },
        ...Object.entries(SORTS).map(([value, [text]]) => el('option', { value, text: `Sort: ${text}` })));
    const refresh = ib('refresh-cw', 'Refresh processes');
    const error = el('p', { class: 'v-err', role: 'alert', hidden: true });
    const body = el('div', { class: 'card' });
    root.append(el('div', { class: 'page' }, el('div', { class: 'systemd-toolbar' }, sort, refresh),
        el('p', { class: 'dim', text: 'CPU usage is relative to the container’s capacity when available, or to one logical CPU.' }),
        error, body));

    const render = () => {
        if (!procs.length) return body.replaceChildren(empty('cpu', loaded ? 'No processes found' : 'Loading processes…'));
        const { root: table, tl } = makeTable(cols);
        const value = SORTS[sort.value][1];
        [...procs].sort((a, b) => value(b) - value(a)).slice(0, 50).forEach((p) => {
            const link = el('button', { type: 'button', class: 'systemd-unit-link', 'aria-label': `Details of process ${p.pid}`, title: p.command },
                el('span', { class: 'mono', text: p.command }));
            link.addEventListener('click', () => openProcess(p));
            tl.append(tr([
                el('span', { class: 'mono', text: String(p.pid) }),
                el('div', { class: 'mt' }, el('span', { text: fmtPercent(p.cpu, 2) }), p.cpu == null ? null : bar(Math.min(100, p.cpu))),
                el('span', { class: 'mono', text: `${Number(p.memory).toFixed(1)}%` }),
                link,
            ], cols));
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
            actions: KILLS.map(([signal, label, iconName, force]) => ({
                label, icon: iconName, danger: true, primary: force,
                onClick: async () => {
                    if (!(await ctx.ui.confirmAction({ title: `${label} process ${p.pid}?`, message: `${p.command}\n\nSends SIG${signal}.`, confirmLabel: label, danger: true }))) return false;
                    try {
                        await ctx.operate({ action: 'host.kill', pid: p.pid, signal });
                        ctx.ui.toast(`Sent SIG${signal} to ${p.pid}`);
                    } finally {
                        load();
                    }
                },
            })),
        });
    };

    sort.addEventListener('change', render);
    refresh.addEventListener('click', () => load(false));
    render();
    return {
        show: () => {
            ctx.setPageActions([]);
            loop.start();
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
