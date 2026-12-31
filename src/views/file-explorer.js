/* Contract: cache remote directory listings, manage host files and browse rsync panes. */
import { icon } from '../icons.js';
import { writeClipboardText } from '../clipboard.js';
import { archiveStem, archiveTree, archiveType, filePath } from '../file-operations.js';
import { confirmAction, openMenu, openSheet, toast } from '../ui.js';
import { btn, el, ib } from './kit.js';
import './file-explorer.css';

const join = (path, name, separator) => path.endsWith(separator) ? `${path}${name}` : `${path}${separator}${name}`;
const posixParent = (path) => path.replace(/\/[^/]+\/?$/, '') || '/';
const supported = (entry) => ['directory', 'file'].includes(entry.type);
const order = (a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name);

export function directoryCache(request) {
    const listings = new Map();
    const pending = new Map();
    const store = (data, expanded) => {
        listings.delete(data.path);
        listings.set(data.path, { data, expanded, expires: Date.now() + 30000 });
        if (listings.size > 512) listings.delete(listings.keys().next().value);
    };
    const fetch = (path, background) => {
        if (pending.has(path)) return pending.get(path);
        const task = request({ action: 'files.tree', path }, { label: 'Browse host files', background })
            .then((data) => {
                if (pending.get(path) !== task) return data;
                store(data, true);
                for (const child of data.children ?? []) {
                    const cached = listings.get(child.path);
                    if (!cached?.expanded || cached.expires <= Date.now()) store(child, false);
                }
                return data;
            })
            .finally(() => { if (pending.get(path) === task) pending.delete(path); });
        pending.set(path, task);
        return task;
    };
    return {
        async load(value) {
            const path = filePath(value);
            const hit = listings.get(path);
            if (!hit || hit.expires <= Date.now()) return fetch(path, false);
            if (!hit.expanded) setTimeout(() => {
                if (listings.get(path) === hit) fetch(path, true).catch(() => {});
            }, 0);
            return hit.data;
        },
        clear() {
            listings.clear();
            pending.clear();
        },
    };
}

export function mountFileExplorer(root, { request, panel, currentDirectory, refreshManager, renderManager, openFile, destinationForm, permissionsForm, onClose, canAddToConfig, addToConfig }) {
    const manager = root.previousElementSibling;
    const cache = directoryCache(request);
    const sizes = new Map();
    const usage = ib('hard-drive', 'Disk usage', { 'data-explorer-size': true });
    const usageStatus = el('p', { class: 'file-explorer-size', role: 'status' });
    manager.querySelector('[data-file-refresh]').after(usage);
    // Own line under the toolbar: inline text overflowed the bar on phones.
    manager.querySelector('.fbar').after(usageStatus);
    const message = el('p', { class: 'status', role: 'status' });
    const close = btn('arrow-left', 'File manager', { 'data-sync-close': true });
    const sidebar = el('div', { class: 'file-explorer-panes' });
    const panes = (panel ? ['Panel host · Left', 'Panel host · Right'] : ['Local files', 'Server files']).map((name, index) => {
        const path = el('input', { class: 'in', 'aria-label': `${name} path`, required: true });
        const filter = el('input', { class: 'in', type: 'search', placeholder: 'Filter files…', 'aria-label': `Filter ${name.toLowerCase()}` });
        const parent = ib('arrow-up', 'Parent directory', { 'data-sync-parent': index });
        const list = el('ul', { class: 'file-explorer-list', 'aria-label': name });
        const status = el('p', { class: 'status', role: 'status' });
        const copy = btn(index ? 'arrow-left' : 'arrow-right', index ? 'Copy to left' : 'Copy to right', { 'data-sync-copy': index });
        const size = panel || index ? ib('hard-drive', 'Calculate disk usage', { 'data-sync-size': index }) : null;
        const form = el('form', { class: 'file-explorer-path', 'data-sync-path': index }, parent, path, el('button', { class: 'btn', type: 'submit', text: 'Go' }));
        const section = el('section', { class: 'card file-explorer-pane', 'aria-label': name },
            el('header', { class: 'file-explorer-header' }, el('h3', { text: name }), size, copy), form, filter, status, list);
        sidebar.append(section);
        return { section, path, filter, parent, list, status, copy, size, nativeLocal: !panel && index === 0, directory: null, selected: null, token: null };
    });
    root.replaceChildren(el('div', { class: 'file-explorer-title' }, close, el('h2', { text: 'Rsync explorer' })), message, sidebar);
    let copying = false;
    let dragged = null;
    let generation = 0;
    let revision = 0;

    const sizeFor = (path) => sizes.get(posixParent(path))?.get(path);
    const entryActions = (entry) => ib('settings-2', `Actions for ${entry.name}`, {
        'data-explorer-entry-actions': entry.name,
        'data-explorer-entry-type': entry.type,
    });
    const updateUsage = () => {
        const path = currentDirectory();
        usage.disabled = !path;
        usageStatus.textContent = sizes.get(path)?.get(path) ?? '';
    };
    function invalidate() {
        revision++;
        cache.clear();
        sizes.clear();
        updateUsage();
        renderManager();
        panes.forEach(render);
    }

    async function measure(path, button, pane) {
        if (!path) return;
        const version = revision;
        button.disabled = true;
        const status = pane?.status ?? usageStatus;
        status.textContent = 'Calculating disk usage…';
        try {
            const data = await request({ action: 'files.size', path }, { label: 'Calculate disk usage' });
            if (version !== revision) return;
            sizes.set(path, new Map(data.sizes.map(({ path, size }) => [path, size])));
            updateUsage();
            if (pane?.directory?.path === path) {
                status.textContent = sizes.get(path).get(path) ?? '';
                render(pane);
            }
            renderManager();
        } catch (error) {
            if (version === revision && (pane?.directory?.path ?? currentDirectory()) === path) status.textContent = error?.message ?? String(error);
        } finally {
            button.disabled = !(pane?.directory?.path ?? currentDirectory());
        }
    }

    const runner = (path, name, session) => async (action, options) => {
        if (session !== generation) throw new Error('The active host changed. Reopen the file actions.');
        const label = action === 'chmod' ? 'Change permissions for' : action[0].toUpperCase() + action.slice(1);
        try {
            await request({ action: `files.${action}`, path, ...options }, { label: `${label} ${name}` });
            if (session === generation) toast(action === 'chmod' ? 'Permissions updated.' : `${label} complete.`);
        } finally {
            if (session === generation) {
                invalidate();
                refreshManager();
                for (const pane of panes) {
                    if (!pane.nativeLocal && pane.directory && !pane.token && !root.hidden) browse(pane, pane.directory.path);
                }
            }
        }
    };

    function extractForm(path, run) {
        const name = path.slice(path.lastIndexOf('/') + 1);
        const directory = posixParent(path);
        destinationForm({
            label: 'Extract', icon: 'package', path, name, directory,
            destination: join(directory, archiveStem(name), '/'),
            run: (destination) => run('extract', { destination }),
        });
    }

    async function openArchive(path) {
        const name = path.slice(path.lastIndexOf('/') + 1);
        const session = generation;
        const body = el('div', { class: 'file-explorer-archive' }, el('p', { class: 'status', role: 'status', text: 'Loading…' }));
        const sheet = openSheet({
            title: name,
            subtitle: path,
            icon: 'archive',
            kind: 'full',
            body,
            actions: [
                { label: 'Close' },
                { label: 'Extract', primary: true, onClick: () => { extractForm(path, runner(path, name, session)); } },
            ],
        });
        const stale = () => session !== generation || !sheet.element.open;
        try {
            const data = await request({ action: 'files.archive', path }, { label: `Read archive ${name}` });
            if (stale()) return;
            if (!data.entries) {
                body.replaceChildren(
                    data.text === null ? el('p', { class: 'status', text: 'This file is not text.' }) : el('pre', { class: 'lines', text: data.text }),
                    ...(data.truncated ? [el('p', { class: 'dim', text: 'Only the beginning of the file is shown.' })] : []),
                );
                return;
            }
            const list = el('div', { class: 'file-explorer-list file-explorer-tree', role: 'group', 'aria-label': 'Archive contents' });
            // Folders start open while filtering, or when the archive has a single top folder.
            const branch = (nodes, open, deep) => el('ul', {}, nodes.map((node) => {
                const row = el('span', { class: 'file-explorer-entry', title: node.type },
                    icon({ directory: 'folder', file: 'file-text', symlink: 'link' }[node.type] ?? 'file'),
                    el('span', { text: node.name }), el('span', { class: 'dim file-explorer-size', text: node.size }));
                return el('li', {}, node.children.length
                    ? el('details', { open }, el('summary', {}, icon('chevron-right'), row), branch(node.children, deep, deep))
                    : row);
            }));
            const show = (query) => {
                const tree = archiveTree(data.entries.filter((entry) => entry.name.toLowerCase().includes(query.toLowerCase())));
                list.replaceChildren(tree.length
                    ? branch(tree, Boolean(query) || tree.length === 1, Boolean(query))
                    : el('p', { class: 'dim', text: query ? 'No matching files.' : 'Empty archive.' }));
            };
            const filter = data.entries.length > 20 ? el('input', { class: 'in', type: 'search', placeholder: 'Filter files…', 'aria-label': 'Filter archive contents' }) : null;
            filter?.addEventListener('input', () => show(filter.value));
            show('');
            body.replaceChildren(...[
                filter,
                list,
                data.truncated ? el('p', { class: 'dim', text: `Only the first ${data.entries.length} entries are shown.` }) : null,
            ].filter(Boolean));
        } catch (error) {
            if (!stale()) body.replaceChildren(el('p', { class: 'status', role: 'status', text: error?.message ?? String(error) }));
        }
    }

    function actions(directory, button) {
        if (!directory) return;
        const name = button.dataset.explorerEntryActions;
        const type = button.dataset.explorerEntryType;
        const path = join(directory, name, '/');
        const session = generation;
        const run = runner(path, name, session);
        openMenu({ title: name, items: [
            ...(type === 'file' && archiveType(name) ? [
                { label: 'View contents', icon: 'eye', onSelect: () => openArchive(path) },
                { label: 'Extract', icon: 'package', onSelect: () => extractForm(path, run) },
            ] : []),
            ...(type === 'file' ? [
                { label: 'Edit text', icon: 'pencil', onSelect: () => openFile(path, button, 'files.read') },
            ] : []),
            { label: 'Copy absolute path', icon: 'clipboard-paste', onSelect: async () => {
                try {
                    await writeClipboardText(path);
                    toast('Absolute path copied.');
                } catch (error) { toast(error?.message ?? String(error)); }
            } },
            ...(type === 'file' || type === 'directory' ? [{
                label: 'Change permissions', icon: 'lock', onSelect: async () => {
                    try {
                        if (session !== generation) return;
                        const { mode } = await request({ action: 'files.mode', path }, { label: `Read permissions for ${name}` });
                        if (session === generation) permissionsForm({ path, name, mode, run: (mode) => run('chmod', { mode }) });
                    } catch (error) { if (session === generation) toast(error?.message ?? String(error)); }
                },
            }] : []),
            ...(canAddToConfig?.() ? [{ label: 'Add to config', icon: 'file-plus', onSelect: () => addToConfig(path) }] : []),
            ...[['Rename', 'pencil'], ['Move', 'arrow-right'], ['Copy', 'copy']].map(([label, icon]) => ({
                label, icon,
                onSelect: () => destinationForm({ label, icon, path, name, directory, run: (destination) => run(label.toLowerCase(), { destination }) }),
            })),
            { label: 'Delete', icon: 'trash-2', danger: true, onSelect: async () => {
                if (!await confirmAction({ title: `Delete ${name}?`, message: `Permanently delete ${path} and any contents?`, confirmLabel: 'Delete' })) return;
                try { await run('delete'); }
                catch (error) { if (session === generation) toast(error?.message ?? String(error)); }
            } },
        ] });
    }

    const updateButtons = () => panes.forEach((pane, index) => {
        const other = panes[1 - index];
        pane.copy.disabled = copying || !pane.selected || !other.directory || pane.token !== null || other.token !== null;
        pane.parent.disabled = !pane.directory || pane.directory.parent === pane.directory.path || pane.token !== null;
        if (pane.size) pane.size.disabled = !pane.directory || pane.token !== null;
    });

    function render(pane) {
        const focused = pane.list.contains(document.activeElement) ? document.activeElement.dataset.syncSelect : null;
        const query = pane.filter.value.toLowerCase();
        const entries = (pane.directory?.entries ?? []).filter((entry) => entry.name.toLowerCase().includes(query));
        const index = panes.indexOf(pane);
        pane.list.replaceChildren(...entries.map((entry) => {
            const kind = { directory: 'folder', file: 'file-text', symlink: 'link' }[entry.type] ?? 'file';
            const select = el('button', {
                class: 'file-explorer-entry', type: 'button', 'data-sync-select': entry.name,
                disabled: !supported(entry), draggable: String(supported(entry)), 'aria-pressed': String(pane.selected?.name === entry.name), title: entry.type,
            }, icon(kind), el('span', { text: entry.name }));
            const open = entry.type === 'directory' ? ib('chevron-right', `Open ${entry.name}`, { 'data-sync-directory': entry.name })
                : !pane.nativeLocal && entry.type === 'file' ? ib('file-text', `Open ${entry.name}`, { 'data-sync-file': entry.name }) : null;
            const editable = !pane.nativeLocal && (supported(entry) || entry.type === 'symlink');
            const size = !pane.nativeLocal && (sizeFor(join(pane.directory.path, entry.name, '/')) ?? entry.size);
            if (open) open.disabled = pane.token !== null;
            const entryMenu = editable ? entryActions(entry) : null;
            if (entryMenu) entryMenu.disabled = pane.token !== null;
            return el('li', { 'data-sync-pane': index }, select, size ? el('span', { class: 'dim', text: size }) : null, open, entryMenu);
        }));
        if (!entries.length && pane.directory && !pane.token) pane.list.append(el('li', { class: 'dim', text: query ? 'No matching files.' : 'Empty directory.' }));
        if (focused != null) {
            const entry = [...pane.list.querySelectorAll('[data-sync-select]:enabled')].find((item) => item.dataset.syncSelect === focused);
            (entry ?? pane.filter).focus({ preventScroll: true });
        }
        updateButtons();
    }

    async function browse(pane, path, { focusFilter = false } = {}) {
        const token = Symbol();
        pane.token = token;
        if (focusFilter) pane.filter.focus();
        pane.status.textContent = 'Loading directory…';
        render(pane);
        try {
            const data = await (pane.nativeLocal
                ? request({ action: 'files.localList', path }, { label: 'Browse local files' })
                : cache.load(path));
            if (pane.token !== token) return;
            if (data.path !== pane.directory?.path) {
                pane.filter.value = '';
                pane.selected = null;
            } else if (!data.entries.some((entry) => entry.name === pane.selected?.name)) {
                pane.selected = null;
            }
            pane.directory = { ...data, entries: [...data.entries].sort(order), separator: data.separator ?? '/', parent: data.parent ?? posixParent(data.path) };
            pane.path.value = data.path;
            pane.status.textContent = sizes.get(data.path)?.get(data.path) ?? '';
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
            if (!to.nativeLocal) invalidate();
            if (!root.hidden) {
                message.textContent = 'Copy complete. Existing files were kept.';
                if (to.directory === token && !to.token) await browse(to, destination);
            }
            if (!to.nativeLocal) refreshManager();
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
        if (button.matches('[data-sync-size]')) {
            const pane = panes[button.dataset.syncSize];
            measure(pane.directory?.path, button, pane);
        }
        if (button.matches('[data-sync-parent]')) {
            const pane = panes[button.dataset.syncParent];
            browse(pane, pane.directory.parent);
        }
        const item = button.closest('[data-sync-pane]');
        if (!item) return;
        const pane = panes[item.dataset.syncPane];
        if (button.matches('[data-sync-directory]')) browse(pane, join(pane.directory.path, button.dataset.syncDirectory, pane.directory.separator), { focusFilter: true });
        if (button.matches('[data-sync-file]')) openFile(join(pane.directory.path, button.dataset.syncFile, '/'), button);
        if (button.matches('[data-explorer-entry-actions]')) actions(pane.directory.path, button);
        if (button.matches('[data-sync-select]')) {
            const name = button.dataset.syncSelect;
            pane.selected = pane.selected?.name === name ? null : pane.directory.entries.find((entry) => entry.name === name);
            pane.list.querySelectorAll('[data-sync-select]').forEach((entry) => entry.setAttribute('aria-pressed', String(entry.dataset.syncSelect === pane.selected?.name)));
            updateButtons();
        }
    });
    // Dragging an entry onto the other pane copies it there, so server to local is a download.
    const dropPane = (event) => dragged && panes.find((pane, index) => index !== dragged.index && pane.section.contains(event.target));
    root.addEventListener('dragstart', (event) => {
        const name = event.target.dataset?.syncSelect;
        if (!name) return;
        dragged = { index: Number(event.target.closest('[data-sync-pane]').dataset.syncPane), name };
        event.dataTransfer.effectAllowed = 'copy';
        event.dataTransfer.setData('text/plain', name);
    });
    root.addEventListener('dragend', () => {
        dragged = null;
        panes.forEach((pane) => pane.section.classList.remove('file-drop'));
    });
    root.addEventListener('dragover', (event) => {
        const pane = dropPane(event);
        panes.forEach((item) => item.section.classList.toggle('file-drop', item === pane));
        if (!pane) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
    });
    root.addEventListener('drop', (event) => {
        if (!dropPane(event)) return;
        event.preventDefault();
        const from = panes[dragged.index];
        from.selected = from.directory?.entries.find((entry) => entry.name === dragged.name) ?? null;
        render(from);
        if (from.copy.disabled) toast('Wait for the current copy or listing to finish.');
        else copy(dragged.index);
    });
    root.addEventListener('submit', (event) => {
        if (!event.target.matches('[data-sync-path]')) return;
        event.preventDefault();
        const pane = panes[event.target.dataset.syncPath];
        browse(pane, pane.path.value);
    });
    root.addEventListener('keydown', (event) => {
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
        const pane = panes.find(({ list, filter }) => list.contains(event.target) || event.target === filter);
        if (!pane || pane.token) return;
        const entries = [...pane.list.querySelectorAll('[data-sync-select]:enabled')];
        const focused = event.target.closest('[data-sync-pane]')?.querySelector('[data-sync-select]:enabled');
        const index = entries.indexOf(focused);
        if (!event.shiftKey && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            const next = index < 0 ? (step > 0 ? 0 : entries.length - 1) : Math.min(entries.length - 1, Math.max(0, index + step));
            entries[next]?.focus();
        } else if (!event.shiftKey && event.key === 'Enter' && (event.target === pane.filter || event.target === focused)) {
            event.preventDefault();
            const entry = focused ?? entries[0];
            const opener = entry?.closest('[data-sync-pane]').querySelector('[data-sync-directory], [data-sync-file]');
            (opener ?? entry)?.click();
        } else if (event.target !== pane.filter && (event.key === 'Backspace' || ([...event.key].length === 1 && event.key !== ' '))) {
            event.preventDefault();
            pane.filter.value = event.key === 'Backspace'
                ? [...pane.filter.value].slice(0, -1).join('')
                : pane.filter.value + event.key;
            pane.filter.focus();
            pane.filter.dispatchEvent(new Event('input'));
        }
    });
    panes.forEach((pane) => pane.filter.addEventListener('input', () => {
        pane.selected = null;
        render(pane);
    }));
    document.addEventListener('click', (event) => {
        const button = event.target.closest('button');
        if (!button || !manager.contains(button)) return;
        if (button.matches('[data-explorer-size]')) measure(currentDirectory(), button);
        if (button.matches('[data-explorer-entry-actions]')) actions(currentDirectory(), button);
    });
    updateUsage();
    return {
        load: cache.load,
        invalidate,
        entryActions,
        sizeFor,
        updateUsage,
        openArchive,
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
            revision++;
            cache.clear();
            sizes.clear();
            usage.disabled = true;
            usageStatus.textContent = '';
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
