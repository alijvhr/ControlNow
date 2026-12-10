/* Contract: shared UI primitives (theme, toast, sheets/dialogs, menus, confirmation, command palette) built from DOM nodes and textContent only; sheets are native modal <dialog>s so focus trap, Esc and focus return come from the platform. */
import { icon } from './icons.js';

/* ---- theme: System/Light/Dark, persisted, applied as data-theme on <html> ---- */
const themeKey = 'controlnow-theme';
const themeColors = { light: '#f2f4f8', dark: '#0e1016' };
const readTheme = () => {
    try {
        const value = localStorage.getItem(themeKey);
        return ['light', 'dark'].includes(value) ? value : 'system';
    } catch {
        return 'system';
    }
};
const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');
export const getTheme = () => readTheme();
export const isDark = () => {
    const theme = readTheme();
    return theme === 'dark' || (theme === 'system' && prefersDark.matches);
};
const applyTheme = () => {
    const theme = readTheme();
    if (theme === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', themeColors[isDark() ? 'dark' : 'light']);
    document.dispatchEvent(new CustomEvent('themechange', { detail: { theme } }));
};
export const setTheme = (theme) => {
    try {
        if (theme === 'system') localStorage.removeItem(themeKey);
        else localStorage.setItem(themeKey, theme);
    } catch {
        /* private mode: the choice lasts for this session only */
    }
    applyTheme();
};
prefersDark.addEventListener('change', applyTheme);
applyTheme();

/* ---- helpers ---- */
const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
};
const iconNode = (value, className = '') => (value instanceof Node ? value.cloneNode(true) : icon(value, className));

export const toast = (message) => {
    const node = document.querySelector('[data-toast]');
    if (!node) return;
    node.textContent = message;
    node.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => {
        node.hidden = true;
    }, 4000);
};

/* ---- sheets ---- */
let sheetCount = 0;
export const openSheet = ({ title, subtitle, icon: iconName, body, actions = [], size = '', kind = 'dialog' } = {}) => {
    const dialog = make('dialog', `ov is-${kind}`);
    const panel = make('div', `dlg ${size}`.trim());
    const titleId = `sheet-title-${++sheetCount}`;
    panel.append(make('span', 'grab'));
    if (title || iconName) {
        const heading = make('div', 'dlg-h');
        if (iconName) {
            const mark = make('span', 'hi');
            mark.append(iconNode(iconName));
            heading.append(mark);
        }
        const text = make('div');
        const name = make('b', '', title ?? '');
        name.id = titleId;
        text.append(name);
        if (subtitle) text.append(make('small', '', subtitle));
        const closeButton = make('button', 'ib');
        closeButton.type = 'button';
        closeButton.setAttribute('aria-label', 'Close');
        closeButton.append(icon('x'));
        closeButton.dataset.sheetClose = '';
        heading.append(text, closeButton);
        panel.append(heading);
        dialog.setAttribute('aria-labelledby', titleId);
    }
    const content = make('div', 'dlg-b');
    if (body) content.append(body);
    panel.append(content);
    const api = { element: dialog, close: () => dialog.open && dialog.close() };
    if (actions.length) {
        const footer = make('div', 'dlg-f');
        actions.forEach((action, index) => {
            const button = make('button', `btn${action.primary ? ' pri' : ''}${action.danger ? ` dng${action.primary ? ' solid' : ''}` : ''}`);
            button.type = 'button';
            button.dataset.sheetAction = String(index);
            if (action.icon) button.append(icon(action.icon));
            button.append(make('span', '', action.label));
            button.addEventListener('click', async () => {
                button.disabled = true;
                try {
                    if ((await action.onClick?.(api)) === false) return;
                    api.close();
                } catch (error) {
                    toast(error?.message ?? String(error));
                } finally {
                    button.disabled = false;
                }
            });
            footer.append(button);
        });
        panel.append(footer);
    }
    dialog.append(panel);
    dialog.addEventListener('click', (event) => {
        if (event.target === dialog || event.target.closest('[data-sheet-close]')) api.close();
    });
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    return api;
};

export const openMenu = ({ title, icon: iconName, items = [] } = {}) => {
    const list = make('div', 'menu');
    list.setAttribute('role', 'menu');
    const sheet = { current: null };
    items.forEach((item) => {
        if (item === 'separator') {
            list.append(make('hr'));
            return;
        }
        const button = make('button', item.danger ? 'dng' : '');
        button.type = 'button';
        button.setAttribute('role', 'menuitem');
        if (item.icon) button.append(iconNode(item.icon));
        button.append(make('span', '', item.label));
        button.addEventListener('click', () => {
            sheet.current.close();
            item.onSelect?.();
        });
        list.append(button);
    });
    sheet.current = openSheet({ title, icon: iconName, body: list, size: 'sm', kind: 'menu' });
    return sheet.current;
};

export const confirmAction = ({ title, message, confirmLabel = 'Confirm', typed, danger = true } = {}) =>
    new Promise((resolve) => {
        let confirmed = false;
        const body = make('div', 'confirm');
        body.append(make('p', '', message ?? ''));
        let input;
        if (typed) {
            const field = make('label', 'fld');
            field.append(make('span', '', `Type ${typed} to confirm`));
            input = make('input', 'in');
            input.autocomplete = 'off';
            input.spellcheck = false;
            field.append(input);
            body.append(field);
        }
        const sheet = openSheet({
            title,
            icon: danger ? 'triangle-alert' : 'check',
            body,
            size: 'sm',
            actions: [
                { label: 'Cancel' },
                { label: confirmLabel, primary: true, danger, onClick: () => { confirmed = true; } },
            ],
        });
        if (danger) sheet.element.querySelector('.hi')?.classList.add('dng');
        const confirmButton = sheet.element.querySelector('[data-sheet-action="1"]');
        if (input) {
            confirmButton.disabled = true;
            input.addEventListener('input', () => {
                confirmButton.disabled = input.value !== typed;
            });
            input.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' && !confirmButton.disabled) confirmButton.click();
            });
            input.focus();
        }
        sheet.element.addEventListener('close', () => resolve(confirmed));
    });

/* ---- command palette ---- */
export const openPalette = (commands = []) => {
    if (document.querySelector('dialog.palette')) return;
    const dialog = make('dialog', 'ov palette');
    dialog.setAttribute('aria-label', 'Command palette');
    const panel = make('div', 'dlg pal');
    const field = make('div', 'pal-in');
    const input = make('input');
    input.type = 'search';
    input.placeholder = 'Search pages, servers, containers…';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-controls', 'palette-list');
    input.setAttribute('aria-label', 'Search commands');
    input.autocomplete = 'off';
    field.append(icon('search'), input, make('span', 'kbd', 'Esc'));
    const list = make('div', 'pal-l');
    list.id = 'palette-list';
    list.setAttribute('role', 'listbox');
    panel.append(field, list);
    dialog.append(panel);
    let visible = [];
    let index = 0;
    const run = (command) => {
        dialog.close();
        command?.run?.();
    };
    const paint = () => {
        const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
        visible = commands.filter((command) => {
            const haystack = `${command.group ?? ''} ${command.label} ${command.hint ?? ''}`.toLowerCase();
            return words.every((word) => haystack.includes(word));
        });
        index = Math.min(index, Math.max(visible.length - 1, 0));
        list.replaceChildren();
        let group;
        visible.forEach((command, position) => {
            if (command.group !== group) {
                group = command.group;
                if (group) list.append(make('h4', '', group));
            }
            const row = make('button');
            row.type = 'button';
            row.tabIndex = -1;
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', String(position === index));
            if (command.icon) row.append(iconNode(command.icon));
            row.append(make('span', '', command.label));
            if (command.hint) row.append(make('span', 'dim', command.hint));
            row.addEventListener('click', () => run(command));
            list.append(row);
        });
        if (!visible.length) list.append(make('p', 'empty', 'No matches.'));
        list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    };
    input.addEventListener('input', () => {
        index = 0;
        paint();
    });
    input.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            index = visible.length ? (index + (event.key === 'ArrowDown' ? 1 : -1) + visible.length) % visible.length : 0;
            paint();
        } else if (event.key === 'Enter') {
            event.preventDefault();
            run(visible[index]);
        }
    });
    dialog.addEventListener('click', (event) => {
        if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    paint();
    input.focus();
};

/* Static <dialog class="dlg"> elements in index.html: backdrop click asks to close, honouring a prevented cancel event. */
document.addEventListener('click', (event) => {
    const dialog = event.target;
    if (!(dialog instanceof HTMLDialogElement) || !dialog.classList.contains('dlg') || dialog.hasAttribute('data-keep-open')) return;
    const box = dialog.getBoundingClientRect();
    const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    if (!inside && dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
});
