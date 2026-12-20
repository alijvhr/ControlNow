/* Contract: select remote file-manager entries and apply no-overwrite file operations. */
import { filePath } from '../file-operations.js';
import { confirmAction, openMenu, toast } from '../ui.js';
import { btn, el } from './kit.js';
import { planFileRenames } from './file-bulk-plan.js';
import './file-bulk.css';

const child = (directory, name) => `${directory === '/' ? '' : directory}/${name}`;
const selectable = ({ type }) => ['file', 'directory', 'symlink'].includes(type);
const labels = {
    download: ['Download', 'download'],
    copy: ['Copy', 'copy'],
    move: ['Move', 'arrow-right'],
    rename: ['Rename by regex', 'pencil'],
    delete: ['Delete', 'trash-2'],
};

export function mountFileBulk(list, { context, request, download, refresh, openForm, field }) {
    const selectVisible = el('input', { type: 'checkbox', 'data-file-select-visible': true });
    const count = el('span', { role: 'status' });
    const actions = btn('settings-2', 'Bulk actions', { 'data-file-bulk-actions': true });
    const toolbar = el('div', { class: 'file-bulk-toolbar', hidden: true },
        el('label', null, selectVisible, 'Select visible'), count, actions);
    list.before(toolbar);
    let scope;
    let running;
    const selected = new Set();
    const current = () => [...list.querySelectorAll('[data-file-select]')];
    const matches = (a, b) => a?.session === b?.session && a?.directory === b?.directory;

    const paint = () => {
        const visible = current();
        for (const box of visible) {
            box.checked = selected.has(box.dataset.fileSelect);
            box.disabled = Boolean(running);
            box.closest('[data-file-row]')?.classList.toggle('file-bulk-selected', box.checked);
        }
        const visibleSelected = visible.filter((box) => box.checked).length;
        toolbar.hidden = !visible.length && !selected.size;
        selectVisible.checked = visible.length > 0 && visibleSelected === visible.length;
        selectVisible.indeterminate = visibleSelected > 0 && !selectVisible.checked;
        selectVisible.disabled = !visible.length || Boolean(running);
        actions.disabled = !selected.size || Boolean(running);
        count.textContent = selected.size ? `${selected.size} selected` : '';
    };

    const run = async (captured, action, operations) => {
        if (running) throw new Error('A bulk action is already running.');
        const initial = context();
        if (!initial.ready || !matches(initial, captured)) throw new Error('The active host or directory changed.');
        running = captured;
        const errors = [];
        let completed = 0;
        paint();
        try {
            for (const { name, destination } of operations) {
                const state = context();
                if (!state.ready || !matches(state, captured)) {
                    errors.push('The active host or directory changed.');
                    break;
                }
                const path = child(captured.directory, name);
                try {
                    if (action === 'download') await download(path);
                    else await request({ action: `files.${action}`, path, destination }, { label: `${labels[action][0]} ${name}` });
                    completed++;
                    if (matches(scope, captured)) selected.delete(name);
                } catch (error) {
                    errors.push(`${name}: ${error?.message ?? String(error)}`);
                }
            }
        } finally {
            running = null;
            paint();
            if (action !== 'download' && context().session === captured.session) refresh();
        }
        if (errors.length && context().session === captured.session) {
            toast(`${completed} of ${operations.length} completed. ${errors[0]}${errors.length > 1 ? ` (${errors.length - 1} more errors)` : ''}`);
        } else if (context().session === captured.session) {
            toast(`${labels[action][0]} complete. ${completed} ${completed === 1 ? 'item' : 'items'} processed.`);
        }
    };

    function openActions() {
        const captured = context();
        if (!captured.ready || running) return;
        const entries = captured.entries.filter((entry) => selected.has(entry.name));
        if (!entries.length) return;
        const items = entries.map(({ name }) => ({ name }));
        const files = entries.filter(({ type }) => type === 'file').map(({ name }) => ({ name }));
        const subtitle = captured.directory;
        const execute = (action, operations = items) => run(captured, action, operations).catch((error) => toast(error.message));
        const destinationForm = (action) => {
            const [label, icon] = labels[action];
            const input = field('Destination directory', { required: true, placeholder: '/absolute/path' });
            openForm({
                title: `${label} ${items.length} selected`, subtitle, icon, label,
                body: el('div', { class: 'form-col' }, input),
                onSubmit: () => {
                    const target = filePath(input.querySelector('input').value);
                    if (target === captured.directory) throw new Error('Choose a different directory.');
                    return run(captured, action, items.map(({ name }) => ({ name, destination: child(target, name) })));
                },
            });
        };
        const renameForm = () => {
            const pattern = field('Regular expression', { required: true, placeholder: '^(.*)\\.txt$' });
            const replace = field('Replacement', { placeholder: '$1.bak' });
            const insensitive = el('input', { type: 'checkbox' });
            const global = el('input', { type: 'checkbox', checked: true });
            const preview = el('div', { class: 'file-bulk-preview', role: 'status' });
            const body = el('div', { class: 'form-col' }, pattern, replace,
                el('label', { class: 'file-bulk-option' }, insensitive, 'Ignore case'),
                el('label', { class: 'file-bulk-option' }, global, 'Replace all occurrences'), preview);
            const expression = pattern.querySelector('input');
            const replacement = replace.querySelector('input');
            const plan = () => {
                if (!expression.value) throw new Error('Enter a regular expression.');
                return planFileRenames(items.map(({ name }) => name), context().entries.map(({ name }) => name),
                    expression.value, replacement.value, `u${global.checked ? 'g' : ''}${insensitive.checked ? 'i' : ''}`);
            };
            body.addEventListener('input', () => {
                if (!expression.value) {
                    preview.replaceChildren();
                    return;
                }
                try {
                    const changes = plan();
                    preview.replaceChildren(
                        el('p', { text: changes.length ? `${changes.length} names will change` : 'No names would change.' }),
                        ...changes.slice(0, 20).map(({ name, next }) => el('div', { text: `${name} → ${next}` })),
                    );
                } catch (error) {
                    preview.textContent = error.message;
                }
            });
            openForm({
                title: 'Rename selected items by regex', subtitle, icon: 'pencil', label: 'Rename', body,
                onSubmit: () => {
                    const changes = plan();
                    if (!changes.length) throw new Error('No names would change.');
                    return run(captured, 'rename', changes.map(({ name, next }) => ({ name, destination: child(captured.directory, next) })));
                },
            });
        };
        openMenu({
            title: `${items.length} selected`,
            items: [
                ...(files.length ? [{ label: files.length === items.length ? 'Download' : `Download ${files.length} files`,
                    icon: 'download', onSelect: () => execute('download', files) }] : []),
                ...['copy', 'move'].map((action) => ({ label: labels[action][0], icon: labels[action][1], onSelect: () => destinationForm(action) })),
                { label: 'Rename by regex', icon: 'pencil', onSelect: renameForm },
                { label: 'Delete', icon: 'trash-2', danger: true, onSelect: async () => {
                    if (await confirmAction({
                        title: `Delete ${items.length} selected?`,
                        message: `Permanently delete the selected items in ${captured.directory} and their contents?`,
                        confirmLabel: 'Delete',
                    })) await execute('delete');
                } },
            ],
        });
    }

    document.addEventListener('change', (event) => {
        const box = event.target;
        if (running || (box !== selectVisible && !list.contains(box))) return;
        if (box !== selectVisible && !box.matches('[data-file-select]')) return;
        const boxes = box === selectVisible ? current() : [box];
        for (const item of boxes) {
            if (box.checked) selected.add(item.dataset.fileSelect);
            else selected.delete(item.dataset.fileSelect);
        }
        paint();
    });
    document.addEventListener('click', (event) => {
        if (event.target.closest('[data-file-bulk-actions]') === actions) openActions();
    });

    return {
        checkbox: (entry) => selectable(entry) ? el('input', {
            type: 'checkbox', class: 'file-bulk-checkbox', 'data-file-select': entry.name, 'aria-label': `Select ${entry.name}`,
        }) : null,
        render() {
            const state = context();
            if (!matches(scope, state)) selected.clear();
            const existing = new Set(state.entries.map(({ name }) => name));
            for (const name of selected) {
                if (!existing.has(name)) selected.delete(name);
            }
            scope = state;
            paint();
        },
        reset() {
            scope = null;
            selected.clear();
            toolbar.hidden = true;
        },
    };
}
