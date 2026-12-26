/* Contract: browse and clear file-backed Nginx logs on the selected host and filter loaded lines. */
import './nginx-logs.css';
import { confirmAction, toast } from '../ui.js';
import { btn, el } from './kit.js';

export function mountNginxLogs(root, operate) {
    const source = el('select', { class: 'in', 'data-nginx-log-source': true });
    const limit = el('select', { class: 'in', 'data-nginx-log-limit': true },
        ...[100, 200, 500, 1000].map((value) => el('option', { value, text: String(value), selected: value === 200 })));
    const search = el('input', { class: 'in', type: 'search', placeholder: 'Filter loaded lines', 'data-nginx-log-search': true });
    const refresh = btn('refresh-cw', 'Refresh logs', { 'data-nginx-log-refresh': true });
    const clear = btn('trash-2', 'Clear log', { 'data-nginx-log-clear': true }, 'dng');
    const discovery = el('p', { class: 'status', role: 'status' });
    const status = el('p', { class: 'status', role: 'status' });
    const output = el('pre', { class: 'lines', tabindex: '0', role: 'region', 'aria-label': 'Recent Nginx log lines', hidden: true });
    const field = (label, control) => el('label', { class: 'fld' }, el('span', { text: label }), control);
    const toolbar = el('div', { class: 'toolbar' },
        field('Log file', source), field('Lines', limit), field('Search', search), refresh, clear);
    root.replaceChildren(toolbar, discovery, status, output);

    let request = 0;
    let lines = [];
    const busy = (loading) => {
        output.setAttribute('aria-busy', String(loading));
        refresh.disabled = clear.disabled = loading || !source.value;
    };
    const render = () => {
        const needle = search.value.trim().toLowerCase();
        const matching = needle ? lines.filter((line) => line.toLowerCase().includes(needle)) : lines;
        output.textContent = matching.join('\n');
        output.hidden = !matching.length;
        status.textContent = !lines.length ? 'This log is empty.'
            : needle ? `${matching.length} of ${lines.length} lines match.` : `${lines.length} recent lines.`;
    };
    const clearOutput = () => {
        lines = [];
        output.textContent = '';
        output.hidden = true;
    };
    const read = async () => {
        if (!source.value) return;
        const current = ++request;
        clearOutput();
        busy(true);
        status.textContent = 'Loading log…';
        try {
            const result = await operate({ action: 'nginx.logs', path: source.value, lines: Number(limit.value) });
            if (request !== current) return;
            lines = result.output ? result.output.split('\n') : [];
            render();
            output.scrollTop = output.scrollHeight;
        } catch (error) {
            if (request === current) status.textContent = `Could not read the log. ${error.message ?? String(error)}`;
        } finally {
            if (request === current) busy(false);
        }
    };
    const clearLog = async () => {
        const path = source.value;
        const current = request;
        if (!await confirmAction({ title: 'Clear this log?', message: `Permanently erase the contents of ${path}?`, confirmLabel: 'Clear log' })) return;
        // The connection may have changed while the dialog was open.
        if (request !== current) return;
        busy(true);
        try {
            await operate({ action: 'nginx.log-clear', path });
            if (request !== current) return;
            toast('Log cleared.');
            await read();
        } catch (error) {
            if (request === current) toast(error.message ?? String(error));
        } finally {
            if (request === current) busy(false);
        }
    };
    const reset = () => {
        request += 1;
        source.replaceChildren();
        search.value = '';
        limit.value = '200';
        toolbar.hidden = true;
        clearOutput();
        discovery.textContent = '';
        status.textContent = 'Select a server to view logs.';
        busy(false);
    };
    const load = async () => {
        const current = ++request;
        const previous = source.value;
        busy(true);
        toolbar.hidden = true;
        clearOutput();
        discovery.textContent = '';
        status.textContent = 'Finding Nginx log files…';
        try {
            const result = await operate({ action: 'nginx.log-files' });
            if (request !== current) return;
            source.replaceChildren(...result.items.map(({ path, types }) =>
                el('option', { value: path, text: `${types.join(' / ')} · ${path}` })));
            if (!result.configurationAvailable) discovery.textContent = 'Some configured logs may be missing because Nginx could not report its full configuration.';
            if (!source.value) {
                status.textContent = 'No Nginx log files found.';
                return;
            }
            if (result.items.some(({ path }) => path === previous)) source.value = previous;
            toolbar.hidden = false;
            await read();
        } catch (error) {
            if (request === current) status.textContent = `Could not find log files. ${error.message ?? String(error)}`;
        } finally {
            if (request === current) busy(false);
        }
    };

    root.addEventListener('click', (event) => {
        if (event.target.closest('[data-nginx-log-refresh]')) read();
        if (event.target.closest('[data-nginx-log-clear]')) clearLog();
    });
    root.addEventListener('change', (event) => {
        if (event.target.matches('[data-nginx-log-source], [data-nginx-log-limit]')) read();
    });
    root.addEventListener('input', (event) => {
        if (lines.length && event.target.matches('[data-nginx-log-search]')) render();
    });
    reset();
    return { load, reset };
}
