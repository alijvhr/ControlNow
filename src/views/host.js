/* Contract: Overview screen. mountHostView(root, ctx) renders live host metrics (polled every 3 s while shown) and returns { show, hide, reset }. Data comes only from ctx.operate (host.* / docker.* actions). */
import './views.css';
import { icon } from '../icons.js';
import { area, bar, btn, dot, el, empty, ib, lbl, makeTable, pill, poller, tr } from './kit.js';
import {
    POLL_MS, WINDOWS, containerCounts, cpuPercent, fmtBytes, fmtDuration, fmtRate, lastN, mean, peak, percentOf, pushSample, rate,
} from './metrics.js';

const CARDS = [
    { key: 'cpu', icon: 'cpu', label: 'CPU', color: 'var(--accent)' },
    { key: 'ram', icon: 'memory-stick', label: 'RAM', color: 'var(--violet)' },
    { key: 'swap', icon: 'database', label: 'Swap', color: 'var(--cyan)' },
    { key: 'disk', icon: 'hard-drive', label: 'Storage', color: 'var(--ok)' },
];
const WIN_LABELS = { '2m': '2 min', '10m': '10 min', '1h': '1 hour' };
const SERIES = ['cpu', 'ram', 'swap', 'disk', 'up', 'down', 'tcp', 'udp'];

const fresh = () => ({
    series: Object.fromEntries(SERIES.map((k) => [k, []])),
    prev: null,
    m: null,
    procs: [],
    services: [],
    filesystems: null,
    docker: null,
    win: { cpu: '2m', ram: '2m', swap: '2m', disk: '2m', spd: '2m', con: '2m' },
    ips: false,
    sort: 'cpu',
    tick: 0,
});

const winSelect = (key) =>
    el('select', { class: 'sel', 'data-host-win': key, 'aria-label': 'Time window' }, ...Object.entries(WIN_LABELS).map(([value, text]) => el('option', { value, text })));
const SORTS = { cpu: ['CPU', (p) => p.cpu], ram: ['RAM', (p) => p.rss], net: ['Network', (p) => (p.rx ?? 0) + (p.tx ?? 0)], io: ['Disk IO', (p) => (p.read ?? 0) + (p.write ?? 0)], pid: ['PID', (p) => p.pid] };
const card = (cls, ...kids) => el('section', { class: `card ${cls}`.trim() }, ...kids);
const slot = (cls = '') => el('div', { class: cls });
const statCell = (label, value) => el('div', {}, el('span', { class: 'lbl', text: label }), el('b', { text: value }));
const miniCell = (label, value, extra = {}) => el('div', {}, el('small', { text: label }), el('b', { text: value, ...extra }));
const legendItem = (color, ...kids) => {
    const swatch = el('i');
    swatch.style.background = color;
    return el('span', {}, swatch, ...kids);
};
const loopback = (a) => /^(127\.|::1$|fe80:)/i.test(a);

export const mountHostView = (root, ctx) => {
    let epoch = 0;
    let state = fresh();
    root.classList.add('v-view', 'v-host');

    const err = el('div', { class: 'v-err', role: 'alert', hidden: true });
    const cardRefs = Object.fromEntries(CARDS.map((c) => [c.key, { big: el('div', { class: 'big' }), sub: el('div', { class: 'sub' }), avg: el('span'), peak: el('span'), chart: slot('chartslot') }]));
    const metricCard = (c) => {
        const r = cardRefs[c.key];
        return card('mc', el('div', { class: 'mc-h' }, lbl(c.icon, c.label), winSelect(c.key)), r.big, r.sub, el('div', { class: 'ap' }, r.avg, r.peak), r.chart);
    };
    const speed = { legend: slot('legend'), chart: slot('chartbox'), totals: slot('statrow') };
    const conn = { body: slot('conn-body') };
    const uptime = slot();
    const dockerBody = slot();
    const ipBody = slot();
    const procBody = slot();
    const svcBody = slot('hsvc-list');
    const svcBadge = slot('hsvc-badge');
    const storageBody = slot();
    const sortSelect = el('select', { class: 'sel', 'data-host-sort': '', 'aria-label': 'Sort processes by' }, ...Object.entries(SORTS).map(([value, [text]]) => el('option', { value, text: `Sort: ${text}` })));
    const ipToggle = ib('eye', 'Reveal addresses', { 'data-host-act': 'ips', 'aria-pressed': 'false' }, 'sm');
    const dockerCard = card('pad hcard-link', lbl('container', 'Docker'), dockerBody);
    dockerCard.setAttribute('role', 'button');
    dockerCard.tabIndex = 0;
    dockerCard.dataset.hostAct = 'docker';

    root.append(
        err,
        el('div', { class: 'page' },
            el('div', { class: 'g4' }, ...CARDS.map(metricCard)),
            card('', el('div', { class: 'sec' }, lbl('hard-drive', 'Mounted filesystems')), storageBody),
            el('div', { class: 'g21' },
                card('pad', el('div', { class: 'ch-h' }, el('div', { class: 'grow' }, lbl('activity', 'Overall speed'), el('div', { class: 'sub', text: 'interface total' })), speed.legend, winSelect('spd')), speed.chart, speed.totals),
                card('pad hcol', el('div', { class: 'ch-h' }, el('span', { class: 'grow' }, lbl('network', 'Connections')), winSelect('con')), conn.body)),
            el('div', { class: 'g3' },
                card('pad', lbl('clock', 'Uptime'), uptime),
                dockerCard,
                card('pad', el('div', { class: 'ch-h' }, el('span', { class: 'grow' }, lbl('globe', 'IP addresses')), ipToggle), ipBody)),
            card('', el('div', { class: 'sec' }, el('span', { class: 'grow' }, lbl('cpu', 'Task manager')), sortSelect, ib('refresh-cw', 'Refresh', { 'data-host-act': 'refresh' }, 'sm')), procBody),
            card('', el('div', { class: 'sec' }, el('span', { class: 'grow' }, lbl('list-checks', 'Services')), svcBadge,
                ib('settings-2', 'Manage systemd units', { 'data-host-act': 'systemd' }, 'sm')), svcBody)),
    );
    root.querySelectorAll('[data-host-win]').forEach((s) => (s.value = '2m'));

    /* ---- rendering ---- */
    const renderMetric = (c) => {
        const r = cardRefs[c.key];
        const m = state.m;
        const values = lastN(state.series[c.key], state.win[c.key]);
        const latest = values.at(-1);
        r.big.replaceChildren(latest == null ? '—' : latest < 10 ? latest.toFixed(1) : latest.toFixed(0), el('small', { text: latest == null ? '' : '%' }));
        const sub = {
            cpu: m && `${m.cores ?? '?'} cores · ${m.model ?? ''}`,
            ram: m && `${fmtBytes(m.memory?.used)} / ${fmtBytes(m.memory?.total)}`,
            swap: m && (m.swap?.total ? `${fmtBytes(m.swap.used)} / ${fmtBytes(m.swap.total)}` : 'No swap'),
            disk: m && `${m.disk?.mount ?? '/'} · ${fmtBytes(m.disk?.used)} / ${fmtBytes(m.disk?.total)}`,
        }[c.key];
        r.sub.textContent = sub || '—';
        r.sub.title = sub || '';
        r.avg.textContent = `AVG ${values.length ? mean(values).toFixed(0) : '—'}%`;
        r.peak.textContent = `PEAK ${values.length ? peak(values).toFixed(0) : '—'}%`;
        r.chart.replaceChildren(area([{ values, color: c.color }], { max: 100, avg: values.length ? mean(values) : null, h: 64, points: WINDOWS[state.win[c.key]] }));
    };
    const yLabel = (text) => el('span', { class: 'ylab', text });
    const renderSpeed = () => {
        const { up, down } = state.series;
        const key = state.win.spd;
        const u = lastN(up, key);
        const d = lastN(down, key);
        const top = Math.max(peak(u), peak(d), 1024) * 1.2;
        speed.legend.replaceChildren(
            legendItem('var(--accent)', icon('arrow-up'), ' ', el('b', { text: fmtRate(u.at(-1)) })),
            legendItem('var(--violet)', icon('arrow-down'), ' ', el('b', { text: fmtRate(d.at(-1)) })),
        );
        speed.chart.replaceChildren(yLabel(fmtRate(top)), area([{ values: d, color: 'var(--violet)' }, { values: u, color: 'var(--accent)' }], { max: top, h: 150, grid: 3, points: WINDOWS[key] }));
        const net = state.m?.network;
        speed.totals.replaceChildren(
            statCell('Sent', net ? fmtBytes(net.tx) : '—'),
            statCell('Received', net ? fmtBytes(net.rx) : '—'),
            statCell('Avg over window', u.length ? `↑ ${fmtRate(mean(u))} ↓ ${fmtRate(mean(d))}` : '—'),
        );
    };
    const renderConnections = () => {
        const key = state.win.con;
        const tcp = lastN(state.series.tcp, key);
        const udp = lastN(state.series.udp, key);
        const total = tcp.map((v, i) => v + (udp[i] ?? 0));
        const top = Math.max(peak(total), 10) * 1.2;
        conn.body.replaceChildren(
            el('div', { class: 'big' }, (total.at(-1) ?? 0).toLocaleString(), ' ', el('small', { text: 'open sockets' })),
            el('div', { class: 'legend' }, legendItem('var(--accent)', 'TCP ', el('b', { text: String(tcp.at(-1) ?? 0) })), legendItem('var(--muted)', 'UDP ', el('b', { text: String(udp.at(-1) ?? 0) }))),
            el('div', { class: 'chartbox' }, yLabel(String(Math.round(top))), area([{ values: total, color: 'var(--accent)' }], { max: top, avg: total.length ? mean(total) : null, h: 150, grid: 3, points: WINDOWS[key] })),
        );
    };
    const renderUptime = () => {
        const m = state.m;
        uptime.replaceChildren(el('div', { class: 'mini' },
            miniCell('Server', m ? fmtDuration(m.uptime) : '—'),
            miniCell('Load', m?.load ? m.load[0].toFixed(2) : '—'),
            miniCell('5m / 15m', m?.load ? `${m.load[1].toFixed(2)} · ${m.load[2].toFixed(2)}` : '—')));
        uptime.title = m ? `${m.os ?? ''} · ${m.kernel ?? ''}` : '';
    };
    const renderDocker = () => {
        const d = state.docker;
        const n = d ? containerCounts(d.list) : null;
        dockerBody.replaceChildren(el('div', { class: 'mini' },
            miniCell('Running', n ? String(n.running) : '—', { class: 'tone-ok' }),
            miniCell('Issues', n ? String(n.issues) : '—', n?.issues ? { class: 'tone-bad' } : {}),
            miniCell('Stopped', n ? String(n.stopped) : '—'),
            miniCell('Images', d?.images != null ? String(d.images) : '—')));
    };
    const renderIps = () => {
        const list = (state.m?.addresses ?? []).filter((a) => !loopback(a.address)).slice(0, 5);
        ipToggle.setAttribute('aria-pressed', String(state.ips));
        ipToggle.title = state.ips ? 'Hide addresses' : 'Reveal addresses';
        ipToggle.replaceChildren(icon(state.ips ? 'eye-off' : 'eye'));
        ipBody.replaceChildren(el('div', { class: 'ipl' }, ...(list.length
            ? list.map((a) => el('div', {}, el('small', { text: a.family === 'inet6' || a.family === 'IPv6' ? 'IPv6' : 'IPv4' }), el('span', { class: state.ips ? '' : 'blur', text: a.address }), el('small', { class: 'dim', text: a.interface }))) : [el('span', { class: 'dim', text: '—' })])));
    };
    const procCols = [
        { label: 'PID', w: '70px', sort: 'pid' }, { label: 'User', w: '86px' }, { label: 'Container', w: '120px' }, { label: 'CPU', w: '100px', sort: 'cpu' },
        { label: 'RAM', w: '110px', sort: 'ram' }, { label: 'Disk IO r/w', w: '130px', sort: 'io' }, { label: 'Net rx/tx', w: '130px', sort: 'net' },
        { label: 'Command', w: 'minmax(160px,1fr)', m: true }, { label: '', w: '40px' },
    ];
    const rate2 = (a, b) => (a == null ? '' : `${fmtRate(a)} / ${fmtRate(b)}`);
    const storageCols = [
        { label: 'Mount', w: 'minmax(0, 3fr)', m: true },
        { label: 'Usage', w: 'minmax(0, 2fr)', m: true },
        { label: 'Available', w: 'minmax(0, 1fr)' },
    ];
    const renderStorage = () => {
        const result = state.filesystems;
        if (!result?.items?.length) {
            const message = result?.error ?? (result ? 'No mounted filesystems found' : 'Loading filesystems…');
            storageBody.replaceChildren(empty('hard-drive', message));
            return;
        }
        const { root: table, tl } = makeTable(storageCols);
        result.items.forEach(({ mount, source, type, size, used, available, usage }) => {
            const device = `${source} · ${type}`;
            tl.append(tr([
                el('div', {},
                    el('div', { class: 't1 mono', text: mount, title: mount }),
                    el('div', { class: 't2', text: device, title: device }),
                    el('div', { class: 'msub', text: `${available} available` })),
                el('div', { class: 'mt' }, el('span', { text: `${usage}% · ${used} / ${size}` }), bar(usage)),
                el('span', { class: 'mono', text: available }),
            ], storageCols));
        });
        storageBody.replaceChildren(table);
    };
    const renderProcs = () => {
        if (!state.procs.length) return procBody.replaceChildren(empty('cpu', 'No data yet'));
        const { root: table, tl } = makeTable(procCols, 900);
        [...tl.firstElementChild.children].forEach((th, i) => {
            const key = procCols[i].sort;
            if (!key) return;
            Object.assign(th.dataset, { hostAct: 'sort', key });
            th.style.cursor = 'pointer';
            if (key === state.sort) th.append(' ↓');
        });
        const value = SORTS[state.sort][1];
        [...state.procs].sort((a, b) => value(b) - value(a)).slice(0, 30).forEach((p) => {
            tl.append(tr([
                el('span', { class: 'mono', text: String(p.pid) }),
                el('span', { class: 'mono dim', text: p.user }),
                el('span', { class: 'mono dim', text: p.container, title: p.container }),
                el('div', { class: 'mt' }, el('span', { text: `${Number(p.cpu).toFixed(1)}%` }), bar(Math.min(100, p.cpu))),
                el('span', { class: 'mono', text: p.rss ? `${fmtBytes(p.rss)} · ${Number(p.memory).toFixed(1)}%` : `${Number(p.memory).toFixed(1)}%` }),
                el('span', { class: 'mono', text: rate2(p.read, p.write) }),
                el('span', { class: 'mono', text: rate2(p.rx, p.tx), title: p.rx == null ? 'Per-process network is not available: host-namespace processes share the host interfaces. Containers show their own namespace traffic.' : 'Traffic of the whole container network namespace' }),
                el('div', { class: 't2 ink', text: p.command, title: p.command }),
                ib('x', 'Kill process', { 'data-host-act': 'kill', 'data-pid': p.pid, 'data-cmd': p.command }, 'sm dng'),
            ], procCols));
        });
        procBody.replaceChildren(table);
    };
    const renderServices = () => {
        const list = [...state.services].sort((a, b) => (b.active === 'failed') - (a.active === 'failed') || a.name.localeCompare(b.name));
        const failed = list.filter((s) => s.active === 'failed').length;
        svcBadge.replaceChildren(list.length ? pill(failed ? 'bad' : 'ok', failed ? `${failed} failed` : `${list.length} active`) : '');
        svcBody.replaceChildren(...(list.length ? list : [null]).map((s) => {
            if (!s) return empty('list-checks', 'No data yet');
            const bad = s.active === 'failed';
            return el('div', { class: 'hsvc' }, dot(bad ? 'bad' : s.sub === 'running' ? 'ok' : ''), el('span', { class: 'mono', text: s.name, title: s.name }), el('span', { class: 'dim mono', text: s.sub }),
                ib(bad ? 'play' : 'rotate-cw', bad ? 'Start' : 'Restart', { 'data-host-act': 'service', 'data-verb': bad ? 'start' : 'restart', 'data-name': s.name }, 'sm'));
        }));
    };
    const renderLive = () => {
        CARDS.forEach(renderMetric);
        renderSpeed();
        renderConnections();
        renderUptime();
        renderIps();
    };
    const renderAll = () => {
        renderLive();
        renderStorage();
        renderDocker();
        renderProcs();
        renderServices();
    };

    /* ---- data ---- */
    const showError = (e, error) => {
        if (e !== epoch) return;
        err.hidden = !error;
        err.textContent = error ? `Could not refresh host data: ${error}` : '';
    };
    const ingest = (m) => {
        const now = Date.now();
        const { series, prev } = state;
        const cpu = cpuPercent(prev?.cpu, m.cpu);
        if (cpu != null) pushSample(series.cpu, cpu);
        pushSample(series.ram, percentOf(m.memory?.used, m.memory?.total));
        pushSample(series.swap, percentOf(m.swap?.used, m.swap?.total));
        pushSample(series.disk, percentOf(m.disk?.used, m.disk?.total));
        if (prev?.net && m.network) {
            const dt = (now - prev.t) / 1000;
            const tx = rate(prev.net.tx, m.network.tx, dt);
            const rx = rate(prev.net.rx, m.network.rx, dt);
            if (tx != null && rx != null) {
                pushSample(series.up, tx);
                pushSample(series.down, rx);
            }
        }
        pushSample(series.tcp, m.sockets?.tcp ?? 0);
        pushSample(series.udp, m.sockets?.udp ?? 0);
        state.prev = { cpu: m.cpu, net: m.network, t: now };
        state.m = m;
    };
    const slow = async (e, background = true) => {
        const ask = (body) => ctx.operate(body, { background });
        const [procs, services, list, images, filesystems] = await Promise.allSettled([ask({ action: 'host.processes' }), ask({ action: 'host.services' }), ask({ action: 'docker.list' }), ask({ action: 'docker.images' }), ask({ action: 'host.filesystems' })]);
        if (e !== epoch) return;
        if (procs.status === 'fulfilled') state.procs = procs.value?.items ?? [];
        if (services.status === 'fulfilled') state.services = services.value?.items ?? [];
        if (list.status === 'fulfilled') state.docker = { list: list.value?.items ?? [], images: images.status === 'fulfilled' ? (images.value?.items ?? []).length : state.docker?.images };
        state.filesystems = filesystems.status === 'fulfilled' ? filesystems.value : { error: 'Could not read filesystem usage' };
        renderStorage();
        renderProcs();
        renderServices();
        renderDocker();
    };
    const poll = async () => {
        const e = epoch;
        try {
            const m = await ctx.operate({ action: 'host.metrics' }, { background: true });
            if (e !== epoch) return;
            ingest(m);
            showError(e, '');
            renderLive();
        } catch (error) {
            showError(e, error?.message ?? String(error));
        }
        if (e !== epoch) return;
        state.tick += 1;
        if (state.tick % 3 === 1) await slow(e);
    };
    const loop = poller(poll, POLL_MS);

    /* ---- actions ---- */
    const attempt = async (e, message, body) => {
        try {
            await ctx.operate(body);
            ctx.ui.toast(message);
        } catch (error) {
            ctx.ui.toast(`Failed: ${error?.message ?? error}`);
        }
        if (e === epoch) await slow(e);
    };
    const actions = {
        docker: () => ctx.go('docker'),
        systemd: () => ctx.go('systemd'),
        ips: () => {
            state.ips = !state.ips;
            renderIps();
        },
        refresh: () => slow(epoch, false),
        sort: (node) => {
            state.sort = node.dataset.key;
            sortSelect.value = state.sort;
            renderProcs();
        },
        kill: async (node) => {
            const { pid, cmd } = node.dataset;
            const ok = await ctx.ui.confirmAction({ title: `Kill process ${pid}?`, message: cmd, confirmLabel: 'Kill', danger: true });
            if (ok) await attempt(epoch, `Sent kill to ${pid}`, { action: 'host.kill', pid: Number(pid) });
        },
        service: async (node) => {
            const { name, verb } = node.dataset;
            if (verb === 'restart' && !(await ctx.ui.confirmAction({ title: `Restart ${name}?`, message: 'The service will be restarted.', confirmLabel: 'Restart' }))) return;
            await attempt(epoch, `${verb === 'start' ? 'Started' : 'Restarted'} ${name}`, { action: `service.${verb}`, name });
        },
    };
    root.addEventListener('click', (event) => {
        const node = event.target.closest('[data-host-act]');
        if (node) actions[node.dataset.hostAct]?.(node);
    });
    root.addEventListener('keydown', (event) => {
        if ((event.key === 'Enter' || event.key === ' ') && event.target === dockerCard) {
            event.preventDefault();
            actions.docker();
        }
    });
    root.addEventListener('change', (event) => {
        if (event.target === sortSelect) {
            state.sort = sortSelect.value;
            return renderProcs();
        }
        const key = event.target.dataset?.hostWin;
        if (!key) return;
        state.win[key] = event.target.value;
        if (key === 'spd') renderSpeed();
        else if (key === 'con') renderConnections();
        else renderMetric(CARDS.find((c) => c.key === key));
    });

    const terminal = btn('square-terminal', 'Terminal', {}, 'ghost');
    terminal.addEventListener('click', () => ctx.go('terminal'));

    renderAll();
    return {
        show: () => {
            ctx.setPageActions([terminal]);
            ctx.setFab(null);
            loop.start();
        },
        hide: () => loop.stop(),
        reset: () => {
            epoch += 1;
            state = fresh();
            root.querySelectorAll('[data-host-win]').forEach((s) => (s.value = '2m'));
            showError(epoch, '');
            renderAll();
        },
    };
};
