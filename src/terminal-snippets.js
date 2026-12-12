/* Contract: manage local single-line commands and insert them into the current terminal. */
import { confirmAction, openSheet, toast } from './ui.js';
import { el } from './views/kit.js';

const key = 'controlnow-terminal-snippets';
const validCommand = (value) => typeof value === 'string' && value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
const read = () => {
    try {
        const saved = JSON.parse(localStorage.getItem(key) ?? '[]');
        return Array.isArray(saved) ? saved.filter((item) =>
            typeof item?.id === 'string' && typeof item.name === 'string' && validCommand(item.command)) : [];
    } catch {
        return [];
    }
};

export const openTerminalSnippets = (insert) => {
    let snippets = read();
    let editing = null;
    const list = el('div', { class: 'terminal-snippet-list' });
    const name = el('input', { class: 'in', required: '', maxlength: 80, autocomplete: 'off' });
    const command = el('input', { class: 'in mono', required: '', maxlength: 4096, spellcheck: 'false', autocomplete: 'off' });
    const save = el('button', { class: 'btn pri', type: 'submit', text: 'Add snippet' });
    const cancel = el('button', { class: 'btn', type: 'button', text: 'Cancel edit' });
    const form = el('form', { class: 'terminal-snippet-form' },
        el('label', { class: 'fld' }, el('span', { text: 'Name' }), name),
        el('label', { class: 'fld' }, el('span', { text: 'Single-line command' }), command),
        el('div', { class: 'terminal-snippet-actions' }, save, cancel));
    const reset = () => {
        editing = null;
        form.reset();
        save.textContent = 'Add snippet';
        cancel.hidden = true;
    };
    const commit = (next) => {
        try {
            localStorage.setItem(key, JSON.stringify(next));
        } catch {
            toast('Could not save snippets on this device.');
            return false;
        }
        snippets = next;
        render();
        return true;
    };
    const button = (label, action) => {
        const node = el('button', { class: 'btn', type: 'button', text: label });
        node.addEventListener('click', action);
        return node;
    };
    const render = () => list.replaceChildren(...(snippets.length ? snippets.map((snippet) =>
        el('div', { class: 'terminal-snippet' },
            el('b', { text: snippet.name }), el('code', { text: snippet.command }),
            el('div', { class: 'terminal-snippet-actions' },
                button('Insert', () => { if (insert(snippet.command)) sheet.close(); }),
                button('Edit', () => {
                    editing = snippet.id;
                    name.value = snippet.name;
                    command.value = snippet.command;
                    save.textContent = 'Save changes';
                    cancel.hidden = false;
                    name.focus();
                }),
                button('Delete', async () => {
                    if (await confirmAction({ title: `Delete ${snippet.name}?`, confirmLabel: 'Delete' }) &&
                        commit(snippets.filter(({ id }) => id !== snippet.id)) && editing === snippet.id) reset();
                }),
            ),
        ),
    ) : [el('p', { class: 'dim', text: 'No snippets saved.' })]));
    form.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!name.value.trim() || !validCommand(command.value)) return toast('Enter a name and a single-line command.');
        const snippet = { id: editing ?? crypto.randomUUID(), name: name.value.trim(), command: command.value };
        const next = editing ? snippets.map((item) => item.id === editing ? snippet : item) : [...snippets, snippet];
        if (commit(next)) reset();
    });
    cancel.addEventListener('click', reset);
    render();
    reset();
    const sheet = openSheet({ title: 'Terminal snippets', icon: 'bookmark',
        body: el('div', { class: 'terminal-snippets' }, list, form) });
};
