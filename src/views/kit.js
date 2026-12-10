/* Contract: DOM/SVG builders and the polling loop shared by the host and docker views; data only ever enters via textContent/attributes. */
import { icon } from '../icons.js';

const svgNs = 'http://www.w3.org/2000/svg';

export const el = (tag, attrs = {}, ...kids) => {
    const node = document.createElement(tag);
    Object.entries(attrs ?? {}).forEach(([key, value]) => {
        if (value == null || value === false) return;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else node.setAttribute(key, value === true ? '' : value);
    });
    node.append(...kids.flat().filter((kid) => kid != null && kid !== false));
    return node;
};
const sv = (tag, attrs = {}, color) => {
    const node = document.createElementNS(svgNs, tag);
    Object.entries(attrs).forEach(([key, value]) => node.setAttribute(key, value));
    if (color) node.style.color = color;
    return node;
};

export const ib = (name, title, attrs = {}, cls = '') =>
    el('button', { type: 'button', class: `ib ${cls}`.trim(), title, 'aria-label': title, ...attrs }, icon(name));
export const btn = (name, label, attrs = {}, cls = '') =>
    el('button', { type: 'button', class: `btn ${cls}`.trim(), ...attrs }, icon(name), el('span', { text: label }));
export const dot = (tone) => el('span', { class: `dot ${tone ?? ''}`.trim() });
export const pill = (tone, text, iconName) => el('span', { class: `pill ${tone ?? ''}`.trim() }, iconName ? icon(iconName) : null, text);
export const lbl = (iconName, text) => el('span', { class: 'lbl' }, icon(iconName), text);
export const empty = (iconName, text) => el('div', { class: 'empty' }, icon(iconName), text);

export const lvl = (p) => (p >= 85 ? 'var(--bad)' : p >= 65 ? 'var(--warn)' : 'var(--ok)');
export const bar = (pct, color) => {
    const fill = el('i');
    const node = el('div', { class: 'bar' }, fill);
    node.set = (p, c) => {
        fill.style.width = `${Math.min(100, Math.max(0, p || 0))}%`;
        fill.style.background = c ?? lvl(p);
    };
    node.set(pct, color);
    return node;
};

let gradientId = 0;
/* Gradient area/line chart drawn to scale: `points` is the window length, so a short history hugs the right edge. */
export const area = (series, { max = 100, avg = null, h = 64, grid = 0, points = 0 } = {}) => {
    const w = 300;
    const n = Math.max(points, 2, ...series.map((s) => s.values.length));
    const top = Math.max(max, 1e-9);
    const y = (v) => (h - 1.5 - (Math.min(Math.max(v, 0), top) / top) * (h - 8)).toFixed(1);
    const svg = sv('svg', { class: 'area', viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    svg.style.height = `${h}px`;
    const defs = sv('defs');
    svg.append(defs);
    for (let i = 1; i <= grid; i += 1) {
        const gy = ((h / (grid + 1)) * i).toFixed(1);
        const line = sv('line', { x1: 0, x2: w, y1: gy, y2: gy, 'stroke-dasharray': '4 4', 'vector-effect': 'non-scaling-stroke' });
        line.style.stroke = 'var(--line)';
        svg.append(line);
    }
    series.forEach((s, i) => {
        if (!s.values.length) return;
        const values = s.values.length === 1 ? [s.values[0], s.values[0]] : s.values;
        const x = (k) => (((n - values.length + k) / (n - 1)) * w).toFixed(1);
        const line = `M${values.map((v, k) => `${x(k)},${y(v)}`).join('L')}`;
        const id = `v-area-${(gradientId += 1)}`;
        const gradient = sv('linearGradient', { id, x1: 0, y1: 0, x2: 0, y2: 1 }, s.color);
        gradient.append(sv('stop', { offset: 0, 'stop-color': 'currentColor', 'stop-opacity': '.38' }), sv('stop', { offset: 1, 'stop-color': 'currentColor', 'stop-opacity': '0' }));
        defs.append(gradient);
        svg.append(sv('path', { d: `${line}L${x(values.length - 1)},${h}L${x(0)},${h}Z`, fill: `url(#${id})` }));
        const stroke = sv('path', { d: line, fill: 'none', 'stroke-width': '1.7', 'vector-effect': 'non-scaling-stroke', stroke: 'currentColor' }, s.color);
        svg.append(stroke);
    });
    if (avg != null) {
        const line = sv('line', { x1: 0, x2: w, y1: y(avg), y2: y(avg), 'stroke-dasharray': '3 3', 'vector-effect': 'non-scaling-stroke' });
        line.style.stroke = 'var(--muted)';
        svg.append(line);
    }
    return svg;
};

/* cols: [{label, w, icon?, m?}]. Rows are appended to `.tl` with `tr()`. */
export const makeTable = (cols, minWidth = 0) => {
    const tl = el('div', { class: 'tl' }, el('div', { class: 'tr th' }, ...cols.map((c) => el('div', { class: 'td' }, c.icon ? icon(c.icon) : null, c.label ?? ''))));
    tl.style.setProperty('--tpl', cols.map((c) => c.w).join(' '));
    tl.style.setProperty('--minw', `${minWidth}px`);
    return { root: el('div', { class: 'tlw' }, tl), tl };
};
export const tr = (cells, cols, attrs = {}) =>
    el('div', { class: 'tr', ...attrs }, ...cells.map((cell, i) => el('div', { class: `td${cols[i]?.m ? ' m' : ''}` }, cell)));

/* Loop that never overlaps itself. `kick()` runs again as soon as the current run ends. */
export const poller = (fn, ms) => {
    let timer = null;
    let active = false;
    let running = false;
    let again = false;
    const schedule = (delay) => {
        clearTimeout(timer);
        timer = setTimeout(tick, delay);
    };
    const tick = async () => {
        timer = null;
        if (!active || running) return;
        running = true;
        try {
            await fn();
        } catch {
            /* the view reports its own errors */
        }
        running = false;
        if (!active) return;
        schedule(again ? 0 : ms);
        again = false;
    };
    return {
        start: () => {
            if (active) return;
            active = true;
            if (running) again = true;
            else schedule(0);
        },
        stop: () => {
            active = false;
            clearTimeout(timer);
            timer = null;
            again = false;
        },
        kick: () => {
            if (!active) return;
            if (running) again = true;
            else schedule(0);
        },
    };
};
