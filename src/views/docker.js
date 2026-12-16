/* Contract: Docker screen. mountDockerView(root, ctx) renders containers (table + inspector, cards on phone), images, volumes and networks, polling docker.* every 3 s while shown. Returns { show, hide, reset, setProject, commands }. */
import './views.css';
import { icon } from '../icons.js';
import { area, bar, btn, dot, el, empty, ib, lbl, makeTable, pill, poller, tr } from './kit.js';
import { mountLogTerminal } from './log-terminal.js';
import { writeClipboardText } from '../clipboard.js';
import {
    POLL_MS, containerCounts, containerTone, dedupePorts, filterContainers, fmtAge, fmtBytes, fmtPercent, fmtRate, fmtSize,
    isValidImageRef, looksSecret, mean, peak, portLabel, projectChips, pushSample, rate, stateLabel,
} from './metrics.js';

const TABS = [['containers', 'Containers', 'box'], ['images', 'Images', 'package'], ['volumes', 'Volumes', 'database'], ['networks', 'Networks', 'network']];
const HISTORY = 60;
const MASK = '••••••••';
const VERBS = { start: 'Started', stop: 'Stopped', restart: 'Restarted', pause: 'Paused', unpause: 'Unpaused' };
const BUILTIN_NETWORKS = new Set(['bridge', 'host', 'none']);
const cpuLimitText = (limit) => limit ? `${Number(limit.toFixed(3))} CPU${limit === 1 ? '' : 's'}` : '';
// Usage and limit on separate lines so narrow phone stat cells never overflow.
const cpuReading = (stats) => [
    fmtPercent(stats?.cpu, 2),
    ...(stats?.cpuLimit ? [el('br'), el('span', { class: 'dim', text: cpuLimitText(stats.cpuLimit) })] : []),
];
const memoryReading = (stats) => stats ? [fmtPercent(stats.memoryPercent, 1), el('br'), el('span', { class: 'dim', text: fmtBytes(stats.memoryUsed) })] : ['—'];
const CT_COLS = [
    { w: '10px' }, { label: 'Name', w: 'minmax(170px,1.6fr)', icon: 'box' }, { label: 'CPU', w: '120px', icon: 'cpu' }, { label: 'Memory', w: '112px', icon: 'memory-stick' },
    { label: 'PIDs', w: '44px', icon: 'list' }, { label: 'Net I/O', w: '100px', icon: 'cloud' }, { label: 'Ports', w: 'minmax(100px,1fr)', icon: 'plug' }, { w: '112px' },
];
const IMG_COLS = [
    { label: 'Repository : tag', w: 'minmax(200px,1.6fr)', icon: 'package', m: true }, { label: 'ID', w: '150px', icon: 'fingerprint' }, { label: 'Size', w: '90px', icon: 'hard-drive' },
    { label: 'Created', w: '120px', icon: 'calendar' }, { label: 'Used by', w: '90px', icon: 'box' }, { w: '56px' },
];
const VOL_COLS = [
    { label: 'Name', w: 'minmax(180px,1.2fr)', icon: 'database', m: true }, { label: 'Mountpoint', w: 'minmax(200px,1.6fr)', icon: 'folder' }, { label: 'Used by', w: 'minmax(120px,1fr)', icon: 'box' }, { w: '56px' },
];
const NET_COLS = [
    { label: 'Name', w: 'minmax(160px,1.3fr)', icon: 'network', m: true }, { label: 'Driver', w: '90px' }, { label: 'Subnet', w: '150px', icon: 'route' },
    { label: 'Gateway', w: '130px' }, { label: 'Containers', w: '100px', icon: 'box' }, { w: '56px' },
];

const fresh = () => ({
    tab: 'containers', list: [], stats: new Map(), hist: new Map(), images: [], volumes: [], networks: [],
    chip: 'all', q: '', fq: { images: '', volumes: '', networks: '' }, sel: null, itab: 'stats',
    inspect: new Map(), pending: new Set(), revealEnv: false, revealed: new Set(), logText: null, loaded: new Set(), tick: 0,
});

const count = (v) => (Array.isArray(v) ? v.length : Number(v) || 0);
const message = (error) => error?.message ?? String(error);

const kv = (rows) =>
    el('dl', { class: 'kv' }, ...rows.flatMap(([iconName, label, value]) => [
        el('dt', { title: label }, icon(iconName), label ? el('span', { text: label }) : null),
        el('dd', { text: value ?? '—', title: value ?? '' }),
    ]));
const portChip = (p) => el('span', { class: `chip${p.host ? ' pub' : ''}`, title: p.host ? 'Published' : 'Exposed only' }, icon(p.host ? 'globe' : 'lock'), portLabel(p));
const statCell = (iconName, label, ...value) => el('div', {}, icon(iconName), el('small', { text: label }), el('b', {}, ...value));

export const mountDockerView = (root, ctx) => {
    let epoch = 0;
    let visible = false;
    let state = fresh();
    const phone = matchMedia('(max-width: 760px)');
    const medium = matchMedia('(max-width: 1150px)');
    const rows = new Map();
    const inspectors = new Set();
    const insps = new WeakMap();
    let fullLogs;
    root.classList.add('v-view', 'v-docker');

    /* ---- skeleton ---- */
    const err = el('div', { class: 'v-err', role: 'alert', hidden: true });
    const tabRefs = Object.fromEntries(TABS.map(([key, label, ic]) => [key, el('b', { text: '0' })]));
    const tabsEl = el('div', { class: 'tabs', role: 'tablist' }, ...TABS.map(([key, label, ic]) => el('button', { type: 'button', role: 'tab', 'data-docker-act': 'tab', 'data-id': key }, icon(ic), label, tabRefs[key])));
    const search = el('input', { 'data-docker-search': '', placeholder: 'Search containers by name, image, ID', 'aria-label': 'Search containers', autocomplete: 'off' });
    const chipsEl = el('div', { class: 'chips' });
    const table = makeTable(CT_COLS, 830);
    const tableEmpty = el('div');
    const tableCard = el('div', { class: 'card tbl' }, table.root, tableEmpty);
    const cardsEl = el('div', { class: 'dcards' });
    const aside = el('aside', { class: 'card insp', 'aria-label': 'Container inspector' });
    inspectors.add(aside);
    const panes = {
        containers: el('div', { class: 'dpane fill' },
            el('div', { class: 'toolbar' }, el('label', { class: 'search' }, icon('search'), search, el('span', { class: 'kbd', text: '/' })), chipsEl),
            el('div', { class: 'split' }, tableCard, cardsEl, aside)),
    };
    const auxPane = (key, placeholder) => {
        const input = el('input', { 'data-docker-filter': key, placeholder, 'aria-label': placeholder, autocomplete: 'off' });
        const body = el('div', { class: 'card' });
        panes[key] = el('div', { class: 'dpane' }, el('div', { class: 'toolbar' }, el('label', { class: 'search' }, icon('search'), input)), body);
        return body;
    };
    const auxBodies = { images: auxPane('images', 'Filter images'), volumes: auxPane('volumes', 'Filter volumes'), networks: auxPane('networks', 'Filter networks') };
    root.append(el('div', { class: 'page' }, tabsEl, err, ...Object.values(panes)));

    /* ---- data helpers ---- */
    const statsOf = (c) => state.stats.get(c.id) ?? state.stats.get(c.shortId) ?? state.stats.get((c.id ?? '').slice(0, 12));
    const find = (id) => state.list.find((c) => c.id === id);
    const visibleList = () => filterContainers(state.list, { chip: state.chip, query: state.q });
    const showError = (e, text) => {
        if (e !== epoch) return;
        err.hidden = !text;
        err.textContent = text ? `Docker: ${text}` : '';
    };
    const op = (body, background = false) => ctx.operate(body, { background });

    /* ---- container rows (updated in place so focus and scroll survive polling) ---- */
    const rowActions = (c, r) => {
        const live = ['running', 'restarting', 'paused'].includes(c.state);
        const sig = String(live);
        if (r.actionSig === sig) return;
        r.actionSig = sig;
        const a = (name, title, act, cls = 'sm') => ib(name, title, { 'data-docker-act': act, 'data-id': c.id }, cls);
        r.actions.replaceChildren(live ? a('square', 'Stop', 'stop') : a('play', 'Start', 'start'), a('rotate-cw', 'Restart', 'restart'), a('scroll-text', 'Logs', 'logs'), a('ellipsis-vertical', 'More', 'menu'));
    };
    const makeRow = (c) => {
        const r = { dot: dot(), name: el('div', { class: 't1' }), image: el('div', { class: 't2' }), cpuTxt: el('div', { class: 'mt' }), cpuBar: bar(0), memTxt: el('div', { class: 'mt' }), memBar: bar(0, 'var(--accent)'),
            pids: el('span', { class: 'mono' }), rx: el('span'), tx: el('span'), ports: el('div', { class: 'ports' }), actions: el('div', { class: 'ra' }), portSig: null, actionSig: null };
        r.el = tr([
            r.dot, el('div', {}, r.name, r.image), el('div', { class: 'mt' }, r.cpuTxt, r.cpuBar), el('div', { class: 'mt' }, r.memTxt, r.memBar), r.pids,
            el('div', { class: 'netc' }, el('span', {}, icon('arrow-down'), r.rx), el('span', {}, icon('arrow-up'), r.tx)), r.ports, r.actions,
        ], CT_COLS, { 'data-docker-act': 'select', 'data-id': c.id, tabindex: '0' });
        return r;
    };
    const updateRow = (r, c) => {
        const s = statsOf(c);
        r.dot.className = `dot ${containerTone(c)}`.trim();
        r.name.textContent = c.name;
        r.image.textContent = c.image;
        r.image.title = c.image;
        r.cpuTxt.replaceChildren(...(s?.cpuLimit ? [el('span', { class: 'dim', text: cpuLimitText(s.cpuLimit) })] : []), fmtPercent(s?.cpu, 2));
        r.cpuBar.set(s?.cpu ?? 0);
        r.memTxt.replaceChildren(...(s?.memoryLimit ? [el('span', { class: 'dim', text: fmtBytes(s.memoryLimit) })] : []), s ? fmtBytes(s.memoryUsed) : '—');
        r.memBar.set(s ? s.memoryPercent : 0, 'var(--accent)');
        r.pids.textContent = s ? String(s.pids) : '—';
        r.rx.textContent = s ? fmtBytes(s.networkRx) : '—';
        r.tx.textContent = s ? fmtBytes(s.networkTx) : '—';
        const ports = dedupePorts(c.ports);
        const sig = ports.map(portLabel).join();
        if (r.portSig !== sig) {
            r.portSig = sig;
            r.ports.replaceChildren(...(ports.length ? ports.map(portChip) : [el('span', { class: 'dim', text: '—' })]));
        }
        rowActions(c, r);
        if (state.sel === c.id) r.el.setAttribute('aria-current', 'true');
        else r.el.removeAttribute('aria-current');
    };
    const emptyMessage = () => (state.loaded.has('list') ? empty('search-x', state.list.length ? 'No containers match' : 'No containers') : empty('loader', 'Loading…'));
    const renderTable = (items) => {
        const seen = new Set();
        items.forEach((c, i) => {
            const r = rows.get(c.id) ?? makeRow(c);
            rows.set(c.id, r);
            seen.add(c.id);
            updateRow(r, c);
            const at = table.tl.children[i + 1];
            if (at !== r.el) table.tl.insertBefore(r.el, at ?? null);
        });
        rows.forEach((r, id) => {
            if (!seen.has(id)) {
                r.el.remove();
                rows.delete(id);
            }
        });
        tableEmpty.replaceChildren(...(items.length ? [] : [emptyMessage()]));
    };

    /* ---- phone cards ---- */
    const cardFor = (c) => {
        const s = statsOf(c);
        const tone = containerTone(c);
        const project = c.project
            ? el('button', { type: 'button', class: 'proj', 'data-docker-act': 'project', 'data-id': c.project, title: 'Show this project' }, icon('layers'), `${c.project} / ${c.service ?? ''}`)
            : el('span', { class: 'proj dim', text: 'standalone' });
        const net = s ? [`↓ ${fmtBytes(s.networkRx)}`, el('br'), `↑ ${fmtBytes(s.networkTx)}`] : ['—'];
        return el('article', { class: 'dcard', 'data-docker-act': 'select', 'data-id': c.id },
            el('div', { class: 'dc-h' }, el('div', { class: 'dc-t' }, el('b', { text: c.name }), project), pill(tone, stateLabel(c)), ib('ellipsis-vertical', 'More', { 'data-docker-act': 'menu', 'data-id': c.id })),
            kv([['fingerprint', '', c.shortId ?? c.id.slice(0, 12)], ['package', '', c.image], ['terminal', '', c.command], ['clock', '', c.statusText], ['plug', '', dedupePorts(c.ports).map(portLabel).join(', ') || '—']]),
            el('div', { class: 'stats4' }, statCell('gauge', 'CPU', ...cpuReading(s)), statCell('memory-stick', 'Memory', ...memoryReading(s)), statCell('cloud', 'Network', ...net), statCell('list', 'PIDs', s ? String(s.pids) : '—')));
    };

    /* ---- toolbar ---- */
    const renderChips = () => {
        const c = state.list;
        const n = containerCounts(c);
        const chips = [
            { key: 'all', label: 'All', count: c.length, ic: 'list' }, { key: 'running', label: 'Running', count: n.running, ic: 'circle-play' },
            { key: 'issues', label: 'Issues', count: n.issues, ic: 'triangle-alert' }, { key: 'stopped', label: 'Stopped', count: c.filter((x) => x.state !== 'running').length, ic: 'circle-stop' },
            ...projectChips(c).map((p) => ({ ...p, ic: p.key === 'standalone' ? 'box' : 'layers' })),
        ];
        if (state.chip.startsWith('proj:') && !chips.some((x) => x.key === state.chip)) chips.push({ key: state.chip, label: state.chip.slice(5), count: 0, ic: 'layers' });
        const sig = JSON.stringify([chips, state.chip]);
        if (chipsEl.dataset.sig === sig) return;
        chipsEl.dataset.sig = sig;
        chipsEl.replaceChildren(...chips.map((x) => {
            const on = x.key === state.chip;
            return el('button', { type: 'button', class: `fchip${on ? ' on' : ''}`, 'aria-pressed': String(on), 'data-docker-act': 'chip', 'data-id': x.key }, icon(on ? 'check' : x.ic), x.label, el('b', { text: String(x.count) }));
        }));
    };

    /* ---- aux tabs ---- */
    const auxTable = (cols, minWidth, items, build, placeholderEmpty) => {
        if (!items.length) return empty('inbox', placeholderEmpty);
        const t = makeTable(cols, minWidth);
        items.forEach((item) => t.tl.append(tr(build(item), cols)));
        return t.root;
    };
    const matches = (q, ...fields) => !q || fields.some((f) => (f ?? '').toLowerCase().includes(q.toLowerCase()));
    const delBtn = (act, id, title) => ib('trash-2', title, { 'data-docker-act': act, 'data-id': id }, 'sm dng');
    const renderAux = (key) => {
        const q = state.fq[key];
        const loaded = state.loaded.has(key);
        if (key === 'images') {
            const items = state.images.filter((m) => matches(q, m.repository, m.tag, m.id));
            auxBodies.images.replaceChildren(auxTable(IMG_COLS, 760, items, (m) => {
                const dangling = m.dangling || m.repository === '<none>';
                return [
                    el('div', {}, el('div', { class: 't1' }, ...(dangling ? [el('span', { class: 'dim', text: '<none>' }), pill('warn', 'dangling')] : [el('span', { text: m.repository, title: m.repository }), el('span', { class: 'chip', text: m.tag })])),
                        el('div', { class: 'msub' }, el('span', {}, icon('hard-drive'), fmtSize(m.size)), el('span', {}, icon('calendar'), fmtAge(m.created)), el('span', {}, icon('box'), String(count(m.containers))))),
                    el('span', { class: 'mono dim', text: m.id.replace(/^sha256:/, '').slice(0, 12), title: m.id }), el('span', { class: 'mono', text: fmtSize(m.size) }), el('span', { class: 'dim', text: fmtAge(m.created) }),
                    count(m.containers) ? pill('ok', String(count(m.containers)), 'box') : pill('', 'unused'),
                    delBtn('img-remove', dangling ? m.id : `${m.repository}:${m.tag}`, 'Remove image'),
                ];
            }, loaded ? 'No images' : 'Loading…'));
        } else if (key === 'volumes') {
            const items = state.volumes.filter((v) => matches(q, v.name, v.mountpoint));
            auxBodies.volumes.replaceChildren(auxTable(VOL_COLS, 760, items, (v) => [
                el('div', {}, el('div', { class: 't1', text: v.name }), el('div', { class: 't2', text: v.driver }), el('div', { class: 'msub' }, el('span', {}, icon('box'), String(count(v.usedBy) || 'unused')))),
                el('span', { class: 't2 block', text: v.mountpoint, title: v.mountpoint }),
                el('div', { class: 'ports' }, ...(Array.isArray(v.usedBy) && v.usedBy.length ? v.usedBy.map((u) => el('span', { class: 'chip', text: u })) : count(v.usedBy) ? [pill('ok', String(count(v.usedBy)), 'box')] : [pill('warn', 'unused')])),
                delBtn('vol-remove', v.name, 'Remove volume'),
            ], loaded ? 'No volumes' : 'Loading…'));
        } else {
            const items = state.networks.filter((n) => matches(q, n.name, n.subnet, n.driver));
            auxBodies.networks.replaceChildren(auxTable(NET_COLS, 700, items, (n) => [
                el('div', {}, el('div', { class: 't1', text: n.name }), el('div', { class: 'msub' }, el('span', { text: n.driver }), el('span', { text: n.subnet || '—' }), el('span', {}, icon('box'), String(count(n.containers))))),
                el('span', { class: 'chip', text: n.driver }), el('span', { class: 'mono', text: n.subnet || '—' }), el('span', { class: 'mono dim', text: n.gateway || '—' }), el('span', { class: 'mono', text: String(count(n.containers)) }),
                BUILTIN_NETWORKS.has(n.name) ? el('span') : delBtn('net-remove', n.name, 'Remove network'),
            ], loaded ? 'No networks' : 'Loading…'));
        }
    };

    /* ---- inspector ---- */
    const chart = (iconName, label, value, svg) => el('div', { class: 'chart' }, el('div', { class: 'l' }, icon(iconName), label, el('b', { text: value })), svg);
    const ensureInspect = (c) => {
        const cached = state.inspect.get(c.id);
        if ((cached && cached.at === c.state) || state.pending.has(c.id)) return cached;
        const e = epoch;
        state.pending.add(c.id);
        op({ action: 'docker.inspect', container: c.id })
            .then((data) => ({ data, at: c.state }), (error) => ({ error: message(error), at: c.state }))
            .then((entry) => {
                if (e !== epoch) return;
                state.pending.delete(c.id);
                state.inspect.set(c.id, entry);
                if (state.sel === c.id) renderInspectors(true);
            });
        return cached;
    };
    const mounts = (list) => list.map((m) => el('div', { class: 'envr mount' }, icon(m.type === 'bind' ? 'folder' : 'database'), el('span', { text: `${m.source} → ${m.destination}`, title: `${m.source} → ${m.destination}` }), el('span', { class: 'chip', text: m.readWrite === false ? 'ro' : (m.mode || 'rw') })));
    const bodyStats = (c) => {
        const s = statsOf(c);
        const h = state.hist.get(c.id);
        if (!s || !h) return [empty('circle-stop', c.state === 'running' ? 'Waiting for stats…' : 'Container is not running')];
        const netTop = Math.max(peak(h.net), 1024) * 1.2;
        return [
            el('div', { class: 'stats4' }, statCell('gauge', 'CPU', ...cpuReading(s)), statCell('memory-stick', 'Memory', ...memoryReading(s)), statCell('cloud', 'Net', fmtBytes(s.networkRx + s.networkTx)), statCell('list', 'PIDs', String(s.pids))),
            chart('cpu', 'CPU', [fmtPercent(s.cpu, 2), cpuLimitText(s.cpuLimit)].filter(Boolean).join(' · '), area([{ values: h.cpu, color: 'var(--accent)' }], { max: 100, avg: mean(h.cpu), h: 70, points: HISTORY })),
            chart('memory-stick', 'Memory', `${fmtBytes(s.memoryUsed)} / ${fmtBytes(s.memoryLimit)}`, area([{ values: h.mem, color: 'var(--violet)' }], { max: 100, h: 70, points: HISTORY })),
            chart('arrow-down-up', 'Network', `↓ ${fmtRate(h.rx)} · ↑ ${fmtRate(h.tx)}`, area([{ values: h.net, color: 'var(--cyan)' }], { max: netTop, h: 70, points: HISTORY })),
            kv([['hard-drive', 'Block I/O', `${fmtBytes(s.blockRead)} / ${fmtBytes(s.blockWrite)}`], ['heart-pulse', 'Status', c.statusText]]),
        ];
    };
    const bodyInfo = (c) => {
        const entry = ensureInspect(c);
        const i = entry?.data;
        if (!entry) return [empty('loader', 'Loading…')];
        if (entry.error) return [empty('triangle-alert', entry.error)];
        const created = new Date(i.created ?? c.created);
        return [
            kv([
                ['fingerprint', 'ID', c.shortId ?? c.id.slice(0, 12)], ['package', 'Image', i.image ?? c.image], ['terminal', 'Command', i.command ?? c.command],
                ['calendar', 'Created', Number.isNaN(created.getTime()) ? String(i.created ?? c.created ?? '—') : created.toLocaleString()], ['clock', 'Status', c.statusText],
                ['repeat', 'Restart', i.restartPolicy || 'no'], ['heart-pulse', 'Health', i.health || '—'],
                ['network', 'Network', (i.networks ?? []).map((n) => `${n.name}${n.ip ? ` · ${n.ip}` : ''}`).join(', ') || '—'], ['layers', 'Project', c.project || '—'],
            ]),
            lbl('plug', 'Ports'), el('div', { class: 'ports' }, ...(dedupePorts(c.ports).map(portChip).length ? dedupePorts(c.ports).map(portChip) : [el('span', { class: 'dim', text: 'No ports' })])),
            lbl('database', 'Mounts'), el('div', { class: 'stack' }, ...((i.mounts ?? []).length ? mounts(i.mounts) : [el('span', { class: 'dim', text: 'No mounts' })])),
        ];
    };
    const bodyEnv = (c) => {
        const entry = ensureInspect(c);
        if (!entry) return [empty('loader', 'Loading…')];
        if (entry.error) return [empty('triangle-alert', entry.error)];
        const env = entry.data.environment ?? [];
        return [
            el('div', { class: 'envh' }, el('span', { class: 'grow' }, lbl('braces', `${env.length} variables`)), btn(state.revealEnv ? 'eye-off' : 'eye', state.revealEnv ? 'Hide' : 'Reveal', { 'data-docker-act': 'env' }, 'ghost')),
            ...env.map((v) => {
                const secret = looksSecret(v.key);
                const shown = state.revealEnv && (!secret || state.revealed.has(`${c.id}:${v.key}`));
                return el('div', { class: 'envr' }, el('span', { text: v.key, title: v.key }), el('span', { class: 'dim', text: shown ? v.value : MASK, title: shown ? v.value : '' }),
                    el('span', { class: 'ra' }, secret && state.revealEnv ? ib('eye', 'Show this value', { 'data-docker-act': 'env-one', 'data-key': v.key }, 'sm') : null, ib('copy', 'Copy value', { 'data-docker-act': 'env-copy', 'data-key': v.key, 'data-id': c.id }, 'sm')));
            }),
        ];
    };
    const BODIES = { stats: bodyStats, info: bodyInfo, env: bodyEnv };
    const buildInspector = (c, host) => {
        const live = ['running', 'restarting', 'paused'].includes(c.state);
        const strip = [
            live ? ['square', 'Stop', 'stop'] : ['play', 'Start', 'start'], ['rotate-cw', 'Restart', 'restart'], c.state === 'paused' ? ['play', 'Unpause', 'unpause'] : ['pause', 'Pause', 'pause'],
            ['scroll-text', 'Logs', 'logs'], ['square-terminal', 'Shell', 'shell'], ['trash-2', 'Remove', 'remove', 'dng'],
        ];
        const copy = el('button', { type: 'button', class: 'chip', title: 'Copy ID', 'data-docker-act': 'copy-id', 'data-id': c.id }, icon('copy'), c.shortId ?? c.id.slice(0, 12));
        const head = el('div', { class: 'in-h' },
            el('div', { class: 'in-t' }, dot(containerTone(c)), el('b', { text: c.name, title: c.name }), pill(containerTone(c), stateLabel(c))),
            el('div', { class: 'in-s' }, c.project ? el('span', { class: 'proj' }, icon('layers'), `${c.project} / ${c.service ?? ''}`) : null, copy),
            el('div', { class: 'in-a' }, ...strip.map(([ic, label, act, cls]) => el('button', { type: 'button', class: `iab ${cls ?? ''}`.trim(), 'data-docker-act': act, 'data-id': c.id }, icon(ic), el('span', { text: label })))),
            el('div', { class: 'itabs', role: 'tablist' }, ...['stats', 'info', 'env', 'logs'].map((k) => el('button', { type: 'button', role: 'tab', class: state.itab === k ? 'on' : '', 'aria-selected': String(state.itab === k), 'data-docker-act': 'itab', 'data-id': k, text: k[0].toUpperCase() + k.slice(1) }))));
        const body = el('div', { class: 'in-b' });
        host.replaceChildren(head, body);
        return body;
    };
    const disposeInspector = (host) => {
        insps.get(host)?.logs?.dispose();
        insps.delete(host);
    };
    const renderInspector = (host, force) => {
        const c = find(state.sel);
        if (!c) {
            disposeInspector(host);
            return host.replaceChildren(empty('mouse-pointer-click', 'Select a container'));
        }
        const sig = [c.id, c.state, containerTone(c), state.itab].join('|');
        let rec = insps.get(host);
        if (!rec || rec.sig !== sig || force) {
            disposeInspector(host);
            rec = { sig, body: buildInspector(c, host) };
            insps.set(host, rec);
            if (state.itab === 'logs') {
                const box = el('div', { class: 'docker-log-terminal tail', 'aria-label': 'Container log preview' });
                rec.logs = mountLogTerminal(box);
                rec.body.addEventListener('click', (ev) => { if (ev.target.closest('[data-docker-copy]')) copy(rec.logs.text()); });
                rec.body.append(box, el('div', { class: 'ra' }, btn('copy', 'Copy', { 'data-docker-copy': '' }, 'ghost'), btn('maximize-2', 'Open full logs', { 'data-docker-act': 'logs', 'data-id': c.id })));
            }
        } else if (state.itab !== 'stats' && state.itab !== 'logs') return;
        if (rec.logs) rec.logs.update(state.logText?.id === c.id ? state.logText.output : 'Loading…');
        else rec.body.replaceChildren(...BODIES[state.itab](c));
    };
    const renderInspectors = (force = false) => {
        inspectors.forEach((host) => {
            if (host !== aside && !host.isConnected) {
                disposeInspector(host);
                inspectors.delete(host);
            } else if (visible && !host.hidden) renderInspector(host, force);
        });
    };
    const fetchLogs = async (e) => {
        const id = state.sel;
        if (!id || state.itab !== 'logs') return;
        try {
            const r = await op({ action: 'docker.logs', container: id, lines: 40 }, true);
            if (e !== epoch || id !== state.sel) return;
            state.logText = { id, output: r.output ?? '' };
        } catch (error) {
            if (e !== epoch || id !== state.sel) return;
            state.logText = { id, output: `Could not read logs: ${message(error)}` };
        }
        if (state.itab === 'logs') renderInspectors();
    };

    /* ---- render ---- */
    const renderContainers = () => {
        const items = visibleList();
        const small = phone.matches;
        tableCard.hidden = small;
        cardsEl.hidden = !small;
        aside.hidden = medium.matches;
        if (small) cardsEl.replaceChildren(...(items.length ? items.map(cardFor) : [emptyMessage()]));
        else renderTable(items);
        renderChips();
        renderInspectors();
    };
    const render = () => {
        TABS.forEach(([key]) => {
            const on = key === state.tab;
            const button = tabsEl.querySelector(`[data-id="${key}"]`);
            button.classList.toggle('on', on);
            button.setAttribute('aria-selected', String(on));
            panes[key].hidden = !on;
        });
        tabRefs.containers.textContent = String(state.list.length);
        tabRefs.images.textContent = String(state.images.length);
        tabRefs.volumes.textContent = String(state.volumes.length);
        tabRefs.networks.textContent = String(state.networks.length);
        if (state.tab === 'containers') renderContainers();
        else renderAux(state.tab);
        root.firstElementChild.classList.toggle('fill', state.tab === 'containers');
    };

    /* ---- polling ---- */
    const AUX = { images: ['docker.images', 'images'], volumes: ['docker.volumes', 'volumes'], networks: ['docker.networks', 'networks'] };
    const loadAux = async (e, keys, background = false) => {
        await Promise.all(keys.map(async (key) => {
            const r = await op({ action: AUX[key][0] }, background);
            if (e !== epoch) return;
            state[AUX[key][1]] = r.items ?? [];
            state.loaded.add(key);
        }));
    };
    const ingestStats = (items) => {
        const now = Date.now();
        state.stats = new Map(items.flatMap((s) => [[s.id, s], [s.id.slice(0, 12), s]]));
        state.list.forEach((c) => {
            const s = statsOf(c);
            if (!s) return;
            const h = state.hist.get(c.id) ?? { cpu: [], mem: [], net: [], prev: null, rx: 0, tx: 0 };
            pushSample(h.cpu, s.cpu, HISTORY);
            pushSample(h.mem, s.memoryPercent, HISTORY);
            if (h.prev) {
                const dt = (now - h.prev.t) / 1000;
                h.rx = rate(h.prev.rx, s.networkRx, dt) ?? 0;
                h.tx = rate(h.prev.tx, s.networkTx, dt) ?? 0;
                pushSample(h.net, h.rx + h.tx, HISTORY);
            }
            h.prev = { rx: s.networkRx, tx: s.networkTx, t: now };
            state.hist.set(c.id, h);
        });
    };
    const poll = async () => {
        const e = epoch;
        let failure = '';
        const guard = async (fn) => {
            try {
                await fn();
            } catch (error) {
                failure ||= message(error);
            }
        };
        await guard(async () => {
            const r = await op({ action: 'docker.list' }, true);
            if (e !== epoch) return;
            state.list = r.items ?? [];
            state.loaded.add('list');
            const ids = new Set(state.list.map((c) => c.id));
            [...state.hist.keys()].forEach((id) => !ids.has(id) && state.hist.delete(id));
            if (state.sel && !ids.has(state.sel)) state.sel = null;
        });
        if (e !== epoch) return;
        render();
        if (state.tab === 'containers') {
            await guard(async () => {
                const r = await op({ action: 'docker.stats' }, true);
                if (e !== epoch) return;
                ingestStats(r.items ?? []);
            });
            if (e !== epoch) return;
            render();
        }
        state.tick += 1;
        const keys = state.tab === 'containers' ? (state.tick % 5 === 1 ? Object.keys(AUX) : []) : [state.tab];
        await guard(() => loadAux(e, keys, true));
        if (e !== epoch) return;
        if (keys.length) render();
        await fetchLogs(e);
        showError(e, failure);
    };
    const loop = poller(poll, POLL_MS);

    /* ---- actions ---- */
    const attempt = async (okText, body, after = () => {}) => {
        const e = epoch;
        try {
            await op(body);
            ctx.ui.toast(okText);
        } catch (error) {
            ctx.ui.toast(`Failed: ${message(error)}`);
        }
        if (e !== epoch) return;
        after();
        loop.kick();
    };
    const perform = (c, verb) => attempt(`${VERBS[verb]} ${c.name}`, { action: `docker.${verb}`, container: c.id }, () => state.inspect.delete(c.id));
    const removeContainer = async (c) => {
        const ok = await ctx.ui.confirmAction({ title: `Remove ${c.name}?`, message: 'The container and its anonymous volumes will be deleted. This cannot be undone.', confirmLabel: 'Remove', typed: c.name, danger: true });
        if (ok) await attempt(`Removed ${c.name}`, { action: 'docker.remove', container: c.id });
    };
    const shell = (c) => ctx.openContainerTerminal(c.id, c.name);
    const copy = (text) => {
        writeClipboardText(text).then(() => ctx.ui.toast('Copied'), () => ctx.ui.toast('Clipboard access was denied.'));
    };
    const openLogs = (c) => {
        fullLogs?.close();
        const e = epoch;
        const input = el('input', { class: 'in', placeholder: 'Filter lines', 'aria-label': 'Filter log lines', autocomplete: 'off' });
        const follow = el('input', { type: 'checkbox', checked: true });
        const box = el('div', { class: 'docker-log-terminal full', 'aria-label': 'Container logs' });
        const copyBtn = btn('copy', 'Copy', {}, 'ghost');
        const body = el('div', { class: 'v-view logs-sheet' }, el('div', { class: 'toolbar' }, input, el('label', { class: 'follow' }, follow, 'Follow'), copyBtn), box);
        const sheet = ctx.ui.openSheet({ title: `Logs · ${c.name}`, subtitle: c.image, icon: 'scroll-text', body, kind: 'full', actions: [] });
        fullLogs = sheet;
        const logs = mountLogTerminal(box);
        copyBtn.addEventListener('click', () => copy(logs.text()));
        let output = 'Loading…';
        let loading = false;
        const paint = () => logs.update(output, input.value);
        const load = async (background = false) => {
            if (loading) return;
            loading = true;
            try {
                output = (await op({ action: 'docker.logs', container: c.id, lines: 500 }, background)).output ?? '';
            } catch (error) {
                output = `Could not read logs: ${message(error)}`;
            } finally {
                loading = false;
            }
            if (e === epoch && sheet.element.open) paint();
        };
        const timer = setInterval(() => {
            if (follow.checked) load(true);
        }, POLL_MS);
        sheet.element.addEventListener('close', () => {
            clearInterval(timer);
            logs.dispose();
            if (fullLogs === sheet) fullLogs = null;
        }, { once: true });
        input.addEventListener('input', paint);
        paint();
        load();
    };
    const openMenu = (c) => {
        const live = ['running', 'restarting', 'paused'].includes(c.state);
        ctx.ui.openMenu({
            title: c.name, icon: 'box',
            items: [
                { icon: live ? 'square' : 'play', label: live ? 'Stop' : 'Start', onSelect: () => perform(c, live ? 'stop' : 'start') },
                { icon: 'rotate-cw', label: 'Restart', onSelect: () => perform(c, 'restart') },
                ...(c.state === 'running' || c.state === 'paused' ? [{ icon: c.state === 'paused' ? 'play' : 'pause', label: c.state === 'paused' ? 'Unpause' : 'Pause', onSelect: () => perform(c, c.state === 'paused' ? 'unpause' : 'pause') }] : []),
                { icon: 'scroll-text', label: 'Logs', onSelect: () => openLogs(c) },
                { icon: 'square-terminal', label: 'Shell', onSelect: () => shell(c) },
                { icon: 'copy', label: 'Copy ID', onSelect: () => copy(c.shortId ?? c.id.slice(0, 12)) },
                'separator',
                { icon: 'trash-2', label: 'Remove', danger: true, onSelect: () => removeContainer(c) },
            ],
        });
    };
    const pull = (image) => {
        if (!isValidImageRef(image)) return ctx.ui.toast('Enter a valid image name, for example nginx:latest');
        ctx.ui.toast(`Pulling ${image}…`);
        return attempt(`Pulled ${image}`, { action: 'docker.image.pull', image }, () => loadAux(epoch, ['images']).then(render, () => {}));
    };
    const openPull = () => {
        const input = el('input', { class: 'in', placeholder: 'nginx:latest', 'aria-label': 'Image name', autocomplete: 'off', spellcheck: 'false' });
        const body = el('div', { class: 'v-view' }, el('label', { class: 'fld' }, el('span', { text: 'Image' }), input), el('p', { class: 'sub', text: 'Large images can take a while to download.' }));
        ctx.ui.openSheet({ title: 'Pull image', icon: 'download', body, kind: 'dialog', actions: [{ label: 'Pull', icon: 'download', primary: true, onClick: () => pull(input.value.trim()) }] });
        setTimeout(() => input.focus(), 50);
    };
    const pruneImages = async () => {
        if (await ctx.ui.confirmAction({ title: 'Prune dangling images?', message: 'Untagged images that no container uses will be deleted.', confirmLabel: 'Prune', danger: true }))
            await attempt('Pruned dangling images', { action: 'docker.image.prune' }, () => loadAux(epoch, ['images']).then(render, () => {}));
    };
    const pruneVolumes = async () => {
        if (await ctx.ui.confirmAction({ title: 'Prune unused volumes?', message: 'Every volume no container uses will be deleted with its data.', confirmLabel: 'Prune', typed: 'prune', danger: true }))
            await attempt('Pruned unused volumes', { action: 'docker.volume.prune' }, () => loadAux(epoch, ['volumes']).then(render, () => {}));
    };
    const removeAux = async (act, id) => {
        const spec = {
            'img-remove': { title: `Remove image ${id}?`, label: 'image', body: { action: 'docker.image.remove', image: id }, key: 'images' },
            'vol-remove': { title: `Remove volume ${id}?`, label: 'volume', body: { action: 'docker.volume.remove', name: id }, key: 'volumes', typed: id },
            'net-remove': { title: `Remove network ${id}?`, label: 'network', body: { action: 'docker.network.remove', name: id }, key: 'networks' },
        }[act];
        if (await ctx.ui.confirmAction({ title: spec.title, message: 'This cannot be undone.', confirmLabel: 'Remove', typed: spec.typed, danger: true }))
            await attempt(`Removed ${spec.label} ${id}`, spec.body, () => loadAux(epoch, [spec.key]).then(render, () => {}));
    };

    const syncChrome = () => {
        if (!visible) return;
        const pullButton = btn('download', 'Pull image', {}, 'acc');
        pullButton.addEventListener('click', openPull);
        const prune = (label, fn) => {
            const b = btn('brush-cleaning', label, {});
            b.addEventListener('click', fn);
            return b;
        };
        ctx.setPageActions({ containers: [pullButton], images: [pullButton, prune('Prune dangling', pruneImages)], volumes: [prune('Prune unused', pruneVolumes)], networks: [] }[state.tab]);
        ctx.setFab(phone.matches ? { icon: 'download', label: 'Pull image', onClick: openPull } : null);
    };
    const setTab = (key) => {
        if (state.tab === key) return;
        state.tab = key;
        render();
        syncChrome();
        loop.kick();
    };
    const select = (id) => {
        const c = find(id);
        if (!c) return;
        state.sel = id;
        state.logText = null;
        state.inspect.forEach((entry, key) => entry.error && state.inspect.delete(key));
        if (medium.matches) {
            const host = el('div', { class: 'v-view insp sheet-insp' });
            host.addEventListener('click', handle);
            inspectors.add(host);
            const sheet = ctx.ui.openSheet({ title: c.name, subtitle: c.image, icon: 'box', body: host, kind: phone.matches ? 'full' : 'drawer', actions: [] });
            renderInspector(host);
            sheet.element.addEventListener('close', () => {
                inspectors.delete(host);
                disposeInspector(host);
            }, { once: true });
        } else {
            rows.forEach((r, key) => (key === id ? r.el.setAttribute('aria-current', 'true') : r.el.removeAttribute('aria-current')));
            renderInspectors();
        }
        fetchLogs(epoch);
    };
    const setChip = (key) => {
        state.chip = key;
        render();
    };

    const onContainer = (fn) => (n) => {
        const c = find(n.dataset.id);
        if (c) fn(c);
    };
    const act = {
        tab: (n) => setTab(n.dataset.id),
        select: (n) => select(n.dataset.id),
        chip: (n) => setChip(n.dataset.id),
        project: (n) => setChip(`proj:${n.dataset.id}`),
        itab: (n) => {
            state.itab = n.dataset.id;
            renderInspectors(true);
            fetchLogs(epoch);
        },
        env: () => {
            state.revealEnv = !state.revealEnv;
            renderInspectors(true);
        },
        'env-one': (n) => {
            state.revealed.add(`${state.sel}:${n.dataset.key}`);
            renderInspectors(true);
        },
        'env-copy': (n) => {
            const value = state.inspect.get(n.dataset.id)?.data?.environment?.find((v) => v.key === n.dataset.key)?.value;
            if (value != null) copy(value);
        },
        'copy-id': (n) => copy(n.textContent.trim()),
        start: onContainer((c) => perform(c, 'start')),
        stop: onContainer((c) => perform(c, 'stop')),
        restart: onContainer((c) => perform(c, 'restart')),
        pause: onContainer((c) => perform(c, 'pause')),
        unpause: onContainer((c) => perform(c, 'unpause')),
        remove: onContainer(removeContainer),
        logs: onContainer(openLogs),
        shell: onContainer(shell),
        menu: onContainer(openMenu),
        'img-remove': (n) => removeAux('img-remove', n.dataset.id),
        'vol-remove': (n) => removeAux('vol-remove', n.dataset.id),
        'net-remove': (n) => removeAux('net-remove', n.dataset.id),
    };
    function handle(event) {
        const node = event.target.closest('[data-docker-act]');
        act[node?.dataset.dockerAct]?.(node);
    }
    root.addEventListener('click', handle);
    root.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && event.target.matches?.('.tr[data-docker-act]')) handle(event);
    });
    root.addEventListener('input', (event) => {
        const filter = event.target.dataset?.dockerFilter;
        if (event.target === search) {
            state.q = search.value;
            renderContainers();
        } else if (filter) {
            state.fq[filter] = event.target.value;
            renderAux(filter);
        }
    });
    document.addEventListener('keydown', (event) => {
        if (visible && state.tab === 'containers' && event.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) && !event.target.isContentEditable) {
            event.preventDefault();
            search.focus();
        }
    });
    const onLayout = () => {
        render();
        syncChrome();
    };
    phone.addEventListener('change', onLayout);
    medium.addEventListener('change', onLayout);

    render();
    return {
        show: () => {
            visible = true;
            syncChrome();
            loop.start();
        },
        hide: () => {
            visible = false;
            loop.stop();
            fullLogs?.close();
            inspectors.forEach(disposeInspector);
        },
        reset: () => {
            epoch += 1;
            state = fresh();
            search.value = '';
            rows.forEach((r) => r.el.remove());
            rows.clear();
            fullLogs?.close();
            inspectors.forEach(disposeInspector);
            root.querySelectorAll('[data-docker-filter]').forEach((i) => (i.value = ''));
            showError(epoch, '');
            render();
        },
        setProject: (name) => {
            state.chip = name ? `proj:${name}` : 'all';
            state.tab = 'containers';
            render();
            syncChrome();
        },
        commands: () => [
            { group: 'Containers', icon: 'download', label: 'Pull image', hint: 'docker pull', run: () => { ctx.go('docker'); openPull(); } },
            ...state.list.flatMap((c) => [
                { group: 'Containers', icon: 'scroll-text', label: `Logs: ${c.name}`, hint: c.image, run: () => { ctx.go('docker'); openLogs(c); } },
                { group: 'Containers', icon: 'rotate-cw', label: `Restart: ${c.name}`, hint: c.image, run: () => perform(c, 'restart') },
                { group: 'Containers', icon: 'square-terminal', label: `Shell: ${c.name}`, hint: c.image, run: () => shell(c) },
            ]),
        ],
    };
};
