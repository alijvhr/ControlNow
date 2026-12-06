/* Contract: local profiles and direct native SSH with optional credential sync. */
import './style.css';
import '@xterm/xterm/css/xterm.css';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import CodeMirror from 'codemirror';
import 'codemirror/lib/codemirror.css';
import 'codemirror/mode/shell/shell.js';
import 'codemirror/mode/nginx/nginx.js';
import 'codemirror/mode/dockerfile/dockerfile.js';
import 'codemirror/mode/yaml/yaml.js';
import 'codemirror/mode/javascript/javascript.js';
import 'codemirror/mode/python/python.js';
import 'codemirror/mode/xml/xml.js';
import 'codemirror/mode/css/css.js';
import 'codemirror/mode/sql/sql.js';

import {
    hostFingerprint,
    native,
    operate,
    terminal as nativeTerminal,
} from './host.js';
import { initializeUpdates } from './updates.js';
import {
    changeProfile,
    events,
    initialize,
    refresh,
    signIn,
    signOut,
} from './profiles.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const state = {
    profiles: [],
    active: null,
    view: 'overview',
    socket: null,
    connectionMessage: '',
    resources: new Map(),
    hash: null,
    filePath: null,
    fileHost: null,
    directory: '/',
    directoryRequest: null,
    fileRequest: null,
    directoryLoaded: false,
    savedContent: '',
};
const names = {
    overview: 'Overview',
    terminal: 'Terminal',
    docker: 'Containers',
    compose: 'Docker Compose',
    files: 'Files',
    vms: 'Virtual machines',
    nginx: 'Nginx',
    firewall: 'Firewall',
};
const inventories = {
    docker: 'docker.list',
    compose: 'compose.list',
    vms: 'vm.list',
    firewall: 'firewall.status',
};
const connected = () => Boolean(state.active && state.socket?.ready);
const selectedProfile = () =>
    state.profiles.find((profile) => profile.id === state.active);
const renderConnection = () => {
    $$('[data-view]').forEach((button) => {
        button.hidden = button.dataset.view !== 'overview' && !connected();
    });
    $('[data-disconnect]').hidden = !state.socket;
    const status = $('[data-server-connection]');
    if (status.textContent !== state.connectionMessage)
        status.textContent = state.connectionMessage;
};
const toast = (message) => {
    const el = $('[data-toast]');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => {
        el.hidden = true;
    }, 4000);
};
const render = () => {
    const list = $('[data-server-list]');
    list.replaceChildren();
    $('[data-server-count]').textContent = state.profiles.length;
    const active = selectedProfile();
    $('[data-active-name]').textContent = active?.name || 'None';
    $('[data-empty]').hidden = state.profiles.length > 0;
    state.profiles.forEach((profile) => {
        const card = $(
            '[data-server-template]',
        ).content.firstElementChild.cloneNode(true);
        card.dataset.id = profile.id;
        $('strong', card).textContent = profile.name;
        $('small', card).textContent =
            `${profile.username}@${profile.host}:${profile.port}`;
        $('.server-badge', card).textContent =
            profile.id === state.active
                ? connected()
                    ? 'CONNECTED'
                    : state.socket
                      ? 'CONNECTING'
                      : 'RECONNECT'
                : 'CONNECT';
        card.classList.toggle('selected', profile.id === state.active);
        list.append(card);
    });
    renderConnection();
};
const applyProfiles = (profiles) => {
    if (JSON.stringify(profiles) === JSON.stringify(state.profiles)) return;
    const before = state.profiles.find(
        (profile) => profile.id === state.active,
    );
    const after = profiles.find((profile) => profile.id === state.active);
    if (
        before &&
        (!after ||
            [
                'host',
                'port',
                'username',
                'auth',
                'secret',
                'passphrase',
            ].some((key) => before[key] !== after[key]) ||
            (before.fingerprint !== after.fingerprint &&
                (!after.fingerprint ||
                    after.fingerprint !== state.socket?.approvedFingerprint)))
    ) {
        clearHost();
    }
    state.profiles = profiles;
    state.active = after?.id ?? null;
    render();
};
const editor = CodeMirror.fromTextArea($('[data-file-content]'), {
    lineNumbers: true,
    lineWrapping: false,
    mode: 'shell',
});
editor.getInputField().setAttribute('aria-label', 'File editor');
const editorMode = (path) => {
    const name = path.split('/').pop().toLowerCase();
    if (name.includes('dockerfile')) return 'dockerfile';
    if (name.endsWith('.conf') || name.includes('nginx')) return 'nginx';
    if (/\.(yaml|yml)$/.test(name)) return 'yaml';
    if (/\.(json|js|mjs)$/.test(name)) return 'javascript';
    if (/\.py$/.test(name)) return 'python';
    if (/\.(xml|html)$/.test(name)) return 'xml';
    if (/\.css$/.test(name)) return 'css';
    if (/\.sql$/.test(name)) return 'sql';
    return 'shell';
};
const closeFile = () => {
    state.hash = null;
    state.filePath = null;
    state.fileHost = null;
    state.savedContent = '';
    $('[data-file-editor]').hidden = true;
    $('[data-file-name]').textContent = '';
    editor.setValue('');
    editor.clearHistory();
};
const resetFiles = () => {
    closeFile();
    state.directory = '/';
    state.directoryRequest = null;
    state.fileRequest = null;
    state.directoryLoaded = false;
    $('[data-file-path]').value = '/';
    $('[data-file-create]').reset();
    $('[data-file-list]').replaceChildren();
};
const canCloseFile = () =>
    !state.filePath ||
    editor.getValue() === state.savedContent ||
    confirm('Discard unsaved changes?');
const showEntries = (data) => {
    state.directory = data.path;
    const list = $('[data-file-list]');
    list.replaceChildren();
    const entries = [...data.entries].sort(
        (a, b) =>
            (a.type === 'directory' ? 0 : 1) -
                (b.type === 'directory' ? 0 : 1) ||
            a.name.localeCompare(b.name),
    );
    if (!entries.length) {
        const empty = document.createElement('p');
        empty.textContent = 'This directory is empty.';
        list.append(empty);
    }
    entries.forEach((entry) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'file-entry';
        button.dataset.fileEntry = entry.name;
        button.dataset.fileType = entry.type;
        button.disabled = !['directory', 'file'].includes(entry.type);
        const icon = document.createElement('span');
        icon.textContent = entry.type === 'directory' ? '▸' : '▤';
        const name = document.createElement('span');
        name.textContent = entry.name;
        const kind = document.createElement('small');
        kind.textContent = entry.type;
        button.append(icon, name, kind);
        list.append(button);
    });
};
const showView = (view) => {
    if (view !== 'overview' && !connected()) return;
    state.view = view;
    $$('[data-screen]').forEach((screen) => {
        screen.hidden = screen.dataset.screen !== view;
    });
    $$('[data-view]').forEach((button) => {
        if (button.dataset.view === view)
            button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
    });
    $('[data-title]').textContent = names[view];
    $('[data-page-name]').textContent = names[view];
    document.body.classList.remove('menu-open');
    $('[data-menu]').setAttribute('aria-expanded', 'false');
    if (view === 'terminal')
        setTimeout(() => {
            if (state.view !== 'terminal') return;
            fit.fit();
            terminal.focus();
        }, 0);
    if (view === 'files') {
        if (!state.directoryLoaded && !state.directoryRequest)
            browseDirectory(state.directory);
        if (state.filePath) setTimeout(() => editor.refresh(), 0);
    }
    if (inventories[view]) loadInventory(view);
};
const terminal = new Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
    fontSize: 13,
    theme: { background: '#10171c', foreground: '#dce8d7', cursor: '#c9eb76' },
});
const fit = new FitAddon();
terminal.loadAddon(fit);
terminal.open($('[data-terminal]'));
terminal.writeln('Select a server and connect to start a shell.');
const clearHost = (message = '') => {
    clearInterval(state.socket?.inventoryTimer);
    state.socket?.close?.().catch(() => {});
    state.socket = null;
    $('[data-host-trust]').close();
    state.connectionMessage = message;
    terminal.clear();
    terminal.reset();
    $('[data-terminal-label]').textContent = 'TERMINAL · DISCONNECTED';
    resetFiles();
    state.resources.clear();
    $('[data-container-search]').value = '';
    $('[data-container-filter]').replaceChildren(
        new Option('All statuses', ''),
    );
    Object.keys(inventories).forEach((view) => {
        const screen = $(`[data-screen="${view}"]`);
        $('[data-resource-list]', screen).replaceChildren();
        $('[data-resource-message]', screen).textContent = '';
    });
    $$('[data-output]').forEach((output) => {
        output.textContent = '';
        if (output.closest('[data-screen="docker"], [data-screen="compose"]'))
            output.hidden = true;
    });
    showView('overview');
    render();
};
const terminalInput = (input) => {
    if (state.socket?.ready)
        state.socket.send(input).catch((error) => toast(String(error)));
};
terminal.onData((input) => {
    for (let offset = 0; offset < input.length; offset += 65536) {
        terminalInput({
            kind: 'text',
            input: input.slice(offset, offset + 65536),
        });
    }
});
terminal.onResize(({ cols, rows }) =>
    terminalInput({ kind: 'resize', cols, rows }),
);
window.addEventListener('resize', () => {
    if (state.view === 'terminal') fit.fit();
});

const needNative = () =>
    toast('Install ControlNow to connect directly over SSH.');
const confirmHostKey = (host, port, fingerprint) => {
    const dialog = $('[data-host-trust]');
    $('[data-trust-host]', dialog).textContent = `${host} (port ${port})`;
    $('[data-trust-fingerprint]', dialog).textContent = fingerprint;
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise((resolve) => {
        dialog.addEventListener(
            'close',
            () => resolve(dialog.returnValue === 'trust'),
            { once: true },
        );
    });
};
const connect = async () => {
    if (!native) return needNative();
    let profile = selectedProfile();
    if (!profile) return toast('Select a server first.');
    if (state.socket) return;
    terminal.clear();
    const label = $('[data-terminal-label]');
    const socket = {};
    const receive = (event) => {
        if (state.socket !== socket) return;
        if (event.kind === 'ready') {
            socket.ready = true;
            label.textContent = 'TERMINAL · CONNECTED';
            state.connectionMessage = `Connected to ${profile.name}.`;
            render();
            refreshInventories();
            socket.inventoryTimer = setInterval(refreshInventories, 60000);
        } else if (event.kind === 'output') {
            terminal.write(
                Uint8Array.from(atob(event.data), (byte) =>
                    byte.charCodeAt(0),
                ),
            );
        } else if (event.kind === 'error') {
            socket.error = event.message;
            terminal.writeln('\r\n' + event.message);
        } else if (event.kind === 'closed') {
            clearHost(
                socket.error || `Connection to ${profile.name} closed.`,
            );
        }
    };
    state.socket = socket;
    state.connectionMessage = `Connecting to ${profile.name}…`;
    label.textContent = 'TERMINAL · CONNECTING';
    render();
    try {
        if (!profile.fingerprint) {
            const { id, host, port } = profile;
            const fingerprint = await hostFingerprint(host, port);
            if (state.socket !== socket) return;
            const trusted = await confirmHostKey(host, port, fingerprint);
            if (state.socket !== socket) return;
            if (!trusted) {
                clearHost('SSH host key was not trusted.');
                return;
            }
            socket.approvedFingerprint = fingerprint;
            await changeProfile(id, (current) => {
                if (
                    !current ||
                    current.host !== host ||
                    current.port !== port ||
                    (current.fingerprint && current.fingerprint !== fingerprint)
                ) {
                    throw new Error('The server profile changed. Reconnect to verify its host key.');
                }
                return { ...current, fingerprint };
            });
            if (state.socket !== socket) return;
            profile = selectedProfile();
        }
        Object.assign(
            socket,
            nativeTerminal(profile, terminal.cols, terminal.rows, receive),
        );
        await socket.start();
    } catch (error) {
        if (state.socket === socket) {
            clearHost(error.message ?? String(error));
        }
    }
};
const resourceActions = new WeakMap();
const renderInventory = (view) => {
    const inventory = state.resources.get(view);
    if (!inventory) return;
    const screen = $(`[data-screen="${view}"]`);
    const list = $('[data-resource-list]', screen);
    let items = inventory.items ?? [];
    if (view === 'docker') {
        const search = $('[data-container-search]').value.trim().toLowerCase();
        const filter = $('[data-container-filter]');
        const selected = filter.value;
        const statuses = [...new Set(items.map((item) => item.status))].sort();
        const options = [
            ...new Set([...statuses, ...(selected ? [selected] : [])]),
        ].sort();
        if (
            options.join('\n') !==
            [...filter.options]
                .slice(1)
                .map((option) => option.value)
                .join('\n')
        ) {
            filter.replaceChildren(
                new Option('All statuses', ''),
                ...options.map((status) => new Option(status, status)),
            );
            filter.value = selected;
        }
        items = items.filter(
            (item) =>
                (!selected || item.status === selected) &&
                (!search ||
                    [item.name, item.id, item.detail].some((value) =>
                        value?.toLowerCase().includes(search),
                    )),
        );
    }
    const message = [
        inventory.error,
        inventory.summary,
        !inventory.items && !inventory.error && 'Loading…',
        inventory.items && !inventory.items.length && 'No items found.',
        inventory.items?.length > 0 &&
            !items.length &&
            'No containers match your filters.',
    ]
        .filter(Boolean)
        .join(' ');
    const status = $('[data-resource-message]', screen);
    if (status.textContent !== message) status.textContent = message;
    const signature = JSON.stringify([
        items,
        inventory.busy,
        inventory.error,
        inventory.updated,
    ]);
    if (inventory.signature === signature) return;
    inventory.signature = signature;
    const focused = document.activeElement;
    const focusedAction = resourceActions.get(focused);
    let nextFocus;
    const rows = items.map((item) => {
        const row = $(
            '[data-resource-template]',
        ).content.firstElementChild.cloneNode(true);
        $('[data-resource-name]', row).textContent = item.name;
        $('[data-resource-detail]', row).textContent = item.detail;
        const indicator = $('[data-resource-status]', row);
        indicator.textContent = inventory.error
            ? `${item.status} (last known)`
            : item.status;
        indicator.dataset.tone = inventory.error ? 'warning' : item.tone;
        indicator.title = `${item.name}: ${item.status}${
            inventory.error ? ' (refresh failed, last known)' : ''
        } · updated ${inventory.updated?.toLocaleTimeString() ?? 'never'}`;
        const actions = $('[data-resource-actions]', row);
        actions.append(
            ...item.actions.map((operation) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'secondary';
                button.textContent = operation.label;
                button.setAttribute(
                    'aria-label',
                    `${operation.label} ${item.name}`,
                );
                button.disabled = Boolean(inventory.busy || inventory.error);
                resourceActions.set(button, { view, item, operation });
                if (
                    focusedAction?.item.id === item.id &&
                    focusedAction.operation.action === operation.action
                )
                    nextFocus = button;
                return button;
            }),
        );
        return row;
    });
    list.replaceChildren(...rows);
    nextFocus?.focus({ preventScroll: true });
};
const loadInventory = async (view) => {
    if (!connected()) return;
    const socket = state.socket;
    let inventory = state.resources.get(view);
    if (!inventory) {
        inventory = {};
        state.resources.set(view, inventory);
    }
    if (inventory.busy || inventory.pending) return;
    const request = operate(selectedProfile(), { action: inventories[view] });
    inventory.pending = request;
    renderInventory(view);
    try {
        const result = await request;
        if (state.socket !== socket || inventory.busy) return;
        inventory.items = result.items;
        inventory.summary = result.summary;
        inventory.error = null;
        inventory.updated = new Date();
    } catch (error) {
        if (state.socket !== socket || inventory.busy) return;
        inventory.error = `Refresh failed: ${error.message ?? String(error)}`;
    } finally {
        inventory.pending = null;
        if (state.socket === socket) renderInventory(view);
    }
};
const refreshInventories = () => {
    Object.keys(inventories).forEach((view) => loadInventory(view));
};
const runResourceAction = async (view, operation, item) => {
    if (!connected()) return;
    const socket = state.socket;
    const profile = selectedProfile();
    const inventory = state.resources.get(view);
    if (!inventory || inventory.busy || (item && inventory.error)) return;
    if (operation.confirm && !confirm(operation.confirm)) return;
    inventory.busy = true;
    renderInventory(view);
    try {
        const data = await operate(profile, {
            action: operation.action,
            ...operation.args,
        });
        if (state.socket !== socket) return;
        const output = $('[data-output]', $(`[data-screen="${view}"]`));
        if (item && output && /\.(logs|status)$/.test(operation.action)) {
            output.textContent = `${item.name} · ${operation.label}\n${data.output || 'No output.'}`;
            output.hidden = false;
        } else {
            toast(`${operation.label} completed.`);
        }
    } catch (error) {
        if (state.socket === socket) toast(error.message ?? String(error));
    } finally {
        await inventory.pending?.catch(() => {});
        inventory.busy = false;
        if (state.socket === socket) {
            renderInventory(view);
            loadInventory(view);
        }
    }
};
const browseDirectory = async (path) => {
    if (!connected()) return;
    const socket = state.socket;
    const request = operate(selectedProfile(), { action: 'files.list', path });
    state.directoryRequest = request;
    try {
        const data = await request;
        if (state.socket !== socket || state.directoryRequest !== request)
            return;
        state.directoryLoaded = true;
        showEntries(data);
        $('[data-file-path]').value = data.path;
    } catch (error) {
        if (state.socket === socket && state.directoryRequest === request) {
            $('[data-file-path]').value = state.directory;
            toast(error.message ?? String(error));
        }
    } finally {
        if (state.directoryRequest === request) state.directoryRequest = null;
    }
};
const editFile = async (action, path, button) => {
    if (!connected() || state.fileRequest) return false;
    const socket = state.socket;
    const saving = action === 'files.write';
    const args = { action, path };
    if (saving) {
        if (!state.hash || state.fileHost !== state.active) return false;
        args.content = editor.getValue();
        args.expectedHash = state.hash;
    } else if (!canCloseFile()) return false;
    const request = operate(selectedProfile(), args);
    state.fileRequest = request;
    button.disabled = true;
    try {
        const data = await request;
        if (state.socket !== socket) return false;
        state.hash = data.hash;
        if (saving) {
            state.savedContent = args.content;
            toast('File saved.');
        } else {
            editor.setOption('mode', editorMode(data.path));
            editor.setOption(
                'lineSeparator',
                /^[^\r\n]*\r\n/.test(data.content) ? '\r\n' : null,
            );
            editor.setValue(data.content);
            editor.clearHistory();
            state.filePath = data.path;
            state.fileHost = state.active;
            state.savedContent = editor.getValue();
            $('[data-file-name]').textContent = data.path;
            $('[data-file-editor]').hidden = false;
            if (state.view === 'files') {
                editor.refresh();
                editor.focus();
            }
        }
        return true;
    } catch (error) {
        if (state.socket === socket) toast(error.message ?? String(error));
        return false;
    } finally {
        if (state.fileRequest === request) state.fileRequest = null;
        button.disabled = false;
    }
};
const action = async (button) => {
    if (!connected()) return;
    const socket = state.socket;
    const screen = button.closest('[data-screen]');
    const actionName = button.dataset.operation;
    if (actionName === 'files.list') {
        await browseDirectory($('[data-file-path]').value);
        return;
    }
    if (actionName === 'files.write') {
        await editFile(actionName, state.filePath, button);
        return;
    }
    const args = {};
    $$('[data-arg]', screen).forEach((input) => {
        if (input.value)
            args[input.dataset.arg] =
                input.type === 'number' ? Number(input.value) : input.value;
    });
    if (actionName === 'firewall.allow') {
        await runResourceAction('firewall', {
            label: 'Allow rule',
            action: actionName,
            args,
        });
        return;
    }
    button.disabled = true;
    try {
        const data = await operate(selectedProfile(), {
            action: actionName,
            ...args,
        });
        if (state.socket === socket)
            $('[data-output]', screen).textContent = data.output;
    } catch (error) {
        if (state.socket === socket) toast(error.message ?? String(error));
    } finally {
        button.disabled = false;
    }
};
const syncAuthFields = (form) => {
    const key = form.elements.auth.value === 'key';
    $('[data-password-field]', form).hidden = key;
    $$('[data-key-field]', form).forEach((field) => {
        field.hidden = !key;
    });
    const saved = state.profiles.find(
        (profile) => profile.id === form.elements.id.value,
    );
    $('[data-use-local-keys]', form).hidden = !(
        key && saved?.auth === 'key' && saved.secret
    );
    form.elements.privateKey.disabled = form.elements.useLocalKeys.checked;
};
document.addEventListener('change', (event) => {
    const form = event.target.closest('[data-profile-form]');
    if (form && [form.elements.auth, form.elements.useLocalKeys].includes(event.target))
        syncAuthFields(form);
    if (event.target.matches('[data-container-filter]'))
        renderInventory('docker');
});
document.addEventListener('input', (event) => {
    if (event.target.matches('[data-container-search]'))
        renderInventory('docker');
});
document.addEventListener('click', async (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.matches('[data-view]')) showView(button.dataset.view);
    if (button.matches('[data-menu]')) {
        button.setAttribute(
            'aria-expanded',
            String(document.body.classList.toggle('menu-open')),
        );
    }
    if (button.matches('[data-add]')) {
        const form = $('[data-profile-form]');
        form.reset();
        form.elements.id.value = '';
        syncAuthFields(form);
        $('[data-dialog-title]').textContent = 'Add a server';
        $('[data-profile-error]').textContent = '';
        $('[data-profile-dialog]').showModal();
    }
    if (button.matches('[data-close]')) $('[data-profile-dialog]').close();
    if (button.matches('[data-refresh]'))
        refresh()
            .then(() => toast('Vault refreshed.'))
            .catch((error) => toast(error.message));
    if (button.matches('[data-disconnect]') && canCloseFile()) clearHost();
    if (button.matches('[data-resource-refresh]'))
        loadInventory(button.closest('[data-screen]').dataset.screen);
    const resource = resourceActions.get(button);
    if (resource)
        runResourceAction(resource.view, resource.operation, resource.item);
    if (button.matches('[data-operation]')) action(button);
    if (button.matches('[data-file-parent]')) {
        const parent = state.directory.replace(/\/[^/]+\/?$/, '') || '/';
        browseDirectory(parent);
    }
    if (button.matches('[data-file-entry]')) {
        const path = `${state.directory.replace(/\/$/, '')}/${button.dataset.fileEntry}`;
        if (button.dataset.fileType === 'directory') browseDirectory(path);
        else editFile('files.read', path, button);
    }
    if (
        button.matches('[data-file-close]') &&
        !state.fileRequest &&
        canCloseFile()
    )
        closeFile();

    if (button.matches('[data-sync-settings]')) {
        $('[data-login-error]').textContent = '';
        $('[data-sync-dialog]').showModal();
    }
    if (button.matches('[data-sync-close]')) $('[data-sync-dialog]').close();
    if (button.matches('[data-logout]')) {
        try {
            await signOut();
        } catch (error) {
            toast(error.message);
        }
    }
    const card = button.closest('.server-card');
    if (!card) return;
    const profile = state.profiles.find((item) => item.id === card.dataset.id);
    if (button.matches('.server-select')) {
        if (!native) return needNative();
        if (state.active !== profile.id) {
            if (!canCloseFile()) return;
            clearHost();
        }
        state.active = profile.id;
        connect();
    }
    if (button.matches('.server-edit')) {
        const form = $('[data-profile-form]');
        form.reset();
        Object.entries(profile).forEach(([key, value]) => {
            if (
                form.elements[key] &&
                key !== 'secret' &&
                key !== 'passphrase'
            ) {
                if (form.elements[key].type === 'checkbox')
                    form.elements[key].checked = Boolean(value);
                else form.elements[key].value = value;
            }
        });
        syncAuthFields(form);
        $('[data-dialog-title]').textContent = 'Edit server';
        $('[data-profile-error]').textContent = '';
        $('[data-profile-dialog]').showModal();
    }
    if (
        button.matches('.server-delete') &&
        confirm(`Delete ${profile.name} from your vault?`)
    ) {
        try {
            await changeProfile(profile.id, null);
        } catch (error) {
            toast(error.message);
        }
    }
});
document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (form.closest('[data-host-trust]')) return;
    event.preventDefault();
    if (form.matches('[data-file-create]')) {
        const name = form.elements.name.value;
        if (!state.directoryLoaded || state.directoryRequest)
            return toast('Browse to a directory before creating a file.');
        if (!name || name === '.' || name === '..' || /[/\r\n]/.test(name))
            return toast('Enter a file name without slashes or line breaks.');
        const directory = state.directory;
        const socket = state.socket;
        const path = `${directory.replace(/\/$/, '')}/${name}`;
        if (
            await editFile(
                'files.create',
                path,
                $('button[type="submit"]', form),
            )
        ) {
            if (state.socket !== socket) return;
            form.reset();
            if (state.directory === directory && !state.directoryRequest)
                browseDirectory(directory);
        }
    }
    if (form.matches('[data-login]')) {
        const button = $('button[type="submit"]', form);
        button.disabled = true;
        try {
            await signIn(
                form.elements.server.value,
                form.elements.password.value,
            );
            $('[data-sync-dialog]').close();
        } catch (error) {
            $('[data-login-error]').textContent = error.message;
        } finally {
            form.elements.password.value = '';
            button.disabled = false;
        }
    }
    if (form.matches('[data-profile-form]')) {
        const fields = new FormData(form);
        const id = fields.get('id') || crypto.randomUUID();
        const payload = {
            name: fields.get('name').trim(),
            host: fields.get('host').trim(),
            port: Number(fields.get('port')),
            username: fields.get('username').trim(),
            fingerprint: fields.get('fingerprint').trim(),
            auth: fields.get('auth'),
            persistent: form.elements.persistent.checked,
            id,
        };
        const credential = payload.auth === 'key'
            ? fields.get('privateKey')?.trim()
            : fields.get('secret');
        const previous = state.profiles.find((profile) => profile.id === id);
        const endpointChanged = previous &&
            (previous.host !== payload.host || previous.port !== payload.port);
        if (endpointChanged && previous.fingerprint === payload.fingerprint)
            payload.fingerprint = '';
        const sameLogin = previous && !endpointChanged &&
            previous.username === payload.username && previous.auth === payload.auth;
        payload.secret = payload.auth === 'key' && fields.has('useLocalKeys')
            ? ''
            : credential || (sameLogin && previous.secret) || '';
        if (payload.auth === 'key' && payload.secret && !fields.has('clearPassphrase')) {
            payload.passphrase =
                fields.get('passphrase') ||
                (!credential && previous?.passphrase) ||
                undefined;
        }
        try {
            if (
                !payload.name ||
                !payload.host ||
                !payload.username ||
                (payload.fingerprint && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(payload.fingerprint))
            ) {
                throw new Error(
                    'Check the server details and any OpenSSH SHA256 fingerprint you entered.',
                );
            }
            if (payload.auth === 'password' && !payload.secret)
                throw new Error(
                    'Enter the SSH credential for this connection.',
                );
            await changeProfile(id, payload);
            $('[data-profile-dialog]').close();
            toast('Server saved.');
        } catch (error) {
            $('[data-profile-error]').textContent = error.message;
        }
    }
});
$('[data-profile-dialog]').addEventListener('close', () =>
    $('[data-profile-form]').reset(),
);
events.addEventListener('change', ({ detail }) => {
    applyProfiles(detail.profiles);
    $('[data-sync-status]').textContent = detail.status;
    $('[data-logout]').hidden = !detail.signedIn;
});
$('[data-sync-dialog]').addEventListener('close', () => {
    $('[data-login] input[name="password"]').value = '';
});
$('[data-native-download]').hidden = native;
if (native) initializeUpdates(canCloseFile);
initialize()
    .then((server) => {
        $('[data-login] input[name="server"]').value = server;
        refresh().catch(() => {});
    })
    .catch((error) =>
        toast(error.message || 'Local vault storage is unavailable.'),
    );
setInterval(() => refresh().catch(() => {}), 5000);
window.addEventListener('online', () => refresh().catch(() => {}));
if (!native && 'serviceWorker' in navigator)
    navigator.serviceWorker.register('/sw.js').catch(() => {});
