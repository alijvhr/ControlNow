/* Contract: browse two directories and rsync the selected entry into the opposite pane. */
import { icon } from '../icons.js';
import { btn, el, ib } from './kit.js';
import './file-explorer.css';

const join = (path, name, separator) => path.endsWith(separator) ? `${path}${name}` : `${path}${separator}${name}`;
const posixParent = (path) => path.replace(/\/[^/]+\/?$/, '') || '/';
const supported = (entry) => ['directory', 'file'].includes(entry.type);
const order = (a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name);

export function mountFileExplorer(root, { request, panel, refreshManager, onClose }) {
    const manager = root.previousElementSibling;
    const message = el('p', { class: 'status', role: 'status' });
    const close = btn('arrow-left', 'File manager', { 'data-sync-close': true });
    const sidebar = el('div', { class: 'file-explorer-panes' });
    const panes = (panel ? ['Panel host · Left', 'Panel host · Right'] : ['Local files', 'Server files · SFTP']).map((name, index) => {
        const path = el('input', { class: 'in', 'aria-label': `${name} path`, required: true });
        const filter = el('input', { class: 'in', type: 'search', placeholder: 'Filter files…', 'aria-label': `Filter ${name.toLowerCase()}` });
        const parent = ib('arrow-up', 'Parent directory', { 'data-sync-parent': index });
        const list = el('ul', { class: 'file-explorer-list', 'aria-label': name });
        const status = el('p', { class: 'status', role: 'status' });
        const copy = btn(index ? 'arrow-left' : 'arrow-right', index ? 'Copy to left' : 'Copy to right', { 'data-sync-copy': index });
        const form = el('form', { class: 'file-explorer-path', 'data-sync-path': index }, parent, path, el('button', { class: 'btn', type: 'submit', text: 'Go' }));
        sidebar.append(el('section', { class: 'card file-explorer-pane', 'aria-label': name },
            el('header', { class: 'file-explorer-header' }, el('h3', { text: name }), copy), form, filter, status, list));
        return { path, filter, parent, list, status, copy, nativeLocal: !panel && index === 0, directory: null, selected: null, token: null };
    });
    root.replaceChildren(el('div', { class: 'file-explorer-title' }, close, el('h2', { text: 'Rsync explorer' })), message, sidebar);
    let copying = false;
    let generation = 0;

    const updateButtons = () => panes.forEach((pane, index) => {
        const other = panes[1 - index];
        pane.copy.disabled = copying || !pane.selected || !other.directory || pane.token !== null || other.token !== null;
        pane.parent.disabled = !pane.directory || pane.directory.parent === pane.directory.path || pane.token !== null;
    });

    function render(pane) {
        const query = pane.filter.value.toLowerCase();
        const entries = (pane.directory?.entries ?? []).filter((entry) => entry.name.toLowerCase().includes(query));
        const index = panes.indexOf(pane);
        pane.list.replaceChildren(...entries.map((entry) => {
            const kind = { directory: 'folder', file: 'file-text', symlink: 'link' }[entry.type] ?? 'file';
            const select = el('button', {
                class: 'file-explorer-entry', type: 'button', 'data-sync-select': entry.name,
                disabled: !supported(entry), 'aria-pressed': String(pane.selected?.name === entry.name), title: entry.type,
            }, icon(kind), el('span', { text: entry.name }));
            const open = entry.type === 'directory' ? ib('chevron-right', `Open ${entry.name}`, { 'data-sync-directory': entry.name }) : null;
            return el('li', { 'data-sync-pane': index }, select, open);
        }));
        if (!entries.length && pane.directory && !pane.token) pane.list.append(el('li', { class: 'dim', text: query ? 'No matching files.' : 'Empty directory.' }));
        updateButtons();
    }

    async function browse(pane, path) {
        const token = Symbol();
        pane.token = token;
        pane.status.textContent = 'Loading directory…';
        updateButtons();
        try {
            const data = await request({ action: pane.nativeLocal ? 'files.localList' : 'files.list', path },
                { label: `Browse ${pane.nativeLocal ? 'local' : panel ? 'panel' : 'SFTP'} files` });
            if (pane.token !== token) return;
            pane.directory = { ...data, entries: [...data.entries].sort(order), separator: data.separator ?? '/', parent: data.parent ?? posixParent(data.path) };
            pane.path.value = data.path;
            pane.filter.value = '';
            pane.selected = null;
            pane.status.textContent = '';
        } catch (error) {
            if (pane.token === token) pane.status.textContent = error?.message ?? String(error);
        } finally {
            if (pane.token === token) {
                pane.token = null;
                render(pane);
            }
        }
    }

    async function copy(index) {
        const from = panes[index];
        const to = panes[1 - index];
        if (from.copy.disabled) return;
        const { name } = from.selected;
        const source = join(from.directory.path, name, from.directory.separator);
        const destination = to.directory.path;
        const token = to.directory;
        const session = generation;
        message.textContent = `Copying ${name}…`;
        copying = true;
        updateButtons();
        try {
            await request({ action: 'files.sync', direction: index ? 'receive' : 'send', source, destination, name }, { label: `Copy ${name} with rsync` });
            if (session !== generation) return;
            if (!root.hidden) {
                message.textContent = 'Copy complete. Existing files were kept.';
                if (to.directory === token && !to.token) await browse(to, destination);
            }
            refreshManager(destination, panel || !to.nativeLocal);
        } catch (error) {
            if (session === generation && !root.hidden) message.textContent = error?.message ?? String(error);
        } finally {
            if (session === generation) {
                copying = false;
                updateButtons();
            }
        }
    }

    const hide = () => {
        root.hidden = true;
        manager.hidden = false;
        manager.querySelector('[data-file-explorer-open]').focus();
        onClose();
    };
    root.addEventListener('click', (event) => {
        const button = event.target.closest('button');
        if (!button) return;
        if (button.matches('[data-sync-close]')) hide();
        if (button.matches('[data-sync-copy]')) copy(Number(button.dataset.syncCopy));
        if (button.matches('[data-sync-parent]')) {
            const pane = panes[button.dataset.syncParent];
            browse(pane, pane.directory.parent);
        }
        const item = button.closest('[data-sync-pane]');
        if (!item) return;
        const pane = panes[item.dataset.syncPane];
        if (button.matches('[data-sync-directory]')) browse(pane, join(pane.directory.path, button.dataset.syncDirectory, pane.directory.separator));
        if (button.matches('[data-sync-select]')) {
            const name = button.dataset.syncSelect;
            pane.selected = pane.selected?.name === name ? null : pane.directory.entries.find((entry) => entry.name === name);
            pane.list.querySelectorAll('[data-sync-select]').forEach((entry) => entry.setAttribute('aria-pressed', String(entry.dataset.syncSelect === pane.selected?.name)));
            updateButtons();
        }
    });
    root.addEventListener('submit', (event) => {
        if (!event.target.matches('[data-sync-path]')) return;
        event.preventDefault();
        const pane = panes[event.target.dataset.syncPath];
        browse(pane, pane.path.value);
    });
    panes.forEach((pane) => pane.filter.addEventListener('input', () => {
        pane.selected = null;
        render(pane);
    }));
    return {
        open(directory) {
            manager.hidden = true;
            root.hidden = false;
            close.focus();
            message.textContent = '';
            for (const [index, pane] of panes.entries()) {
                if (!pane.directory && !pane.token) browse(pane, pane.nativeLocal ? null : index ? directory : '/');
            }
        },
        reset() {
            generation++;
            copying = false;
            root.hidden = true;
            manager.hidden = false;
            for (const pane of panes) {
                pane.directory = null;
                pane.token = null;
                pane.selected = null;
                pane.path.value = '';
                pane.filter.value = '';
                pane.status.textContent = '';
                render(pane);
            }
        },
    };
}
