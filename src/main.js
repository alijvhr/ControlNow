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
    parkedShells: new Map(),
    terminalModifiers: { ctrl: false, alt: false },
    resources: new Map(),
    hash: null,
    filePath: null,
    fileHost: null,
    directory: '/',
    directoryRequest: null,
    fileRequest: null,
    nginxTab: 'sites',
    directoryLoaded: false,
    composeFilter: null,
    vmDetail: null,
    savedContent: '',
};
const names = {
    overview: 'Servers',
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
                : state.parkedShells.has(profile.id) ? 'CONNECTED' : 'CONNECT';
        card.classList.toggle('selected', profile.id === state.active);
        card.classList.toggle('connecting', profile.id === state.active && Boolean(state.socket) && !connected());
        list.append(card);
    });
    renderConnection();
};
const connectionChanged = (before, after, socket) =>
    !after ||
    ['host', 'port', 'username', 'auth', 'secret', 'passphrase', 'persistent']
        .some((key) => before[key] !== after[key]) ||
    (before.fingerprint !== after.fingerprint &&
        (!after.fingerprint || after.fingerprint !== socket?.approvedFingerprint));
const applyProfiles = (profiles) => {
    if (JSON.stringify(profiles) === JSON.stringify(state.profiles)) return;
    const before = selectedProfile();
    const after = profiles.find((profile) => profile.id === state.active);
    if (before && connectionChanged(before, after, state.socket)) clearHost();
    for (const [id, socket] of state.parkedShells) {
        const next = profiles.find((profile) => profile.id === id);
        if (connectionChanged(socket.profile, next, socket)) disposeShell(socket);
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
    const panel = $('[data-file-editor]');
    panel.close();
    panel.hidden = true;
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
    $('[data-file-path-edit]').textContent = data.path;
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
    const socket = state.socket;
    if (socket && view !== 'overview') {
        clearTimeout(socket.idleTimer);
        socket.expiresAt = null;
    }
    if (socket && view === 'overview' && state.view !== 'overview') {
        const gracePeriod = 5 * 60 * 1000;
        socket.expiresAt = Date.now() + gracePeriod;
        socket.idleTimer = setTimeout(() => {
            if (state.socket === socket) {
                clearHost('SSH disconnected after five minutes away from the workspace.');
            } else {
                disposeShell(socket);
                render();
            }
        }, gracePeriod);
    }
    state.view = view;
    $('[data-app]').dataset.activeView = view;
    $('[data-add]').hidden = view !== 'overview';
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
    $('[data-workspace-name]').textContent =
        view === 'overview' ? 'WORKSPACE' : selectedProfile().name;
    document.body.classList.remove('menu-open');
    $('[data-menu]').setAttribute('aria-expanded', 'false');
    if (view === 'terminal')
        setTimeout(() => {
            if (state.view !== 'terminal') return;
            fitTerminal();
        }, 0);
    if (view === 'files') {
        if (!state.directoryLoaded && !state.directoryRequest)
            browseDirectory(state.directory);
        if (state.filePath) setTimeout(() => editor.refresh(), 0);
    }
    if (view === 'nginx') loadNginx();
    if (inventories[view]) loadInventory(view);
};
const makeTerminal = () => new Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
    fontSize: 13,
    theme: { background: '#10171c', foreground: '#dce8d7', cursor: '#c9eb76' },
});
let terminal;
let fit;
const attachShell = (socket) => {
    terminal = socket.terminal;
    fit = socket.fit;
    socket.element.hidden = false;
};
const vmTerminal = makeTerminal();
const vmFit = new FitAddon();
vmTerminal.loadAddon(vmFit);
vmTerminal.open($('[data-vm-terminal]'));
const activeTerminal = () => state.vmConsole ? vmTerminal : terminal;
const returnToShell = (focus = true) => {
    const console = state.vmConsole;
    state.vmConsole = null;
    console?.close?.().catch(() => {});
    $('[data-vm-terminal]').hidden = true;
    $('[data-terminal]').hidden = false;
    $('[data-terminal-shell]').hidden = true;
    $('[data-terminal-label]').textContent = `TERMINAL · ${selectedProfile()?.name ?? ''}`;
    if (focus && state.view === 'terminal') {
        fit.fit();
        terminal.focus();
    }
};
const resetTerminalModifiers = () => {
    state.terminalModifiers = { ctrl: false, alt: false };
    $$('[data-terminal-modifier]').forEach((button) =>
        button.setAttribute('aria-pressed', 'false'),
    );
};
const disposeShell = (socket) => {
    if (socket.disposed) return;
    socket.disposed = true;
    clearTimeout(socket.idleTimer);
    clearInterval(socket.inventoryTimer);
    state.parkedShells.delete(socket.profile.id);
    socket.close?.().catch(() => {});
    socket.terminal.dispose();
    socket.element.remove();
};
const clearHost = (message = '', retainShell = false) => {
    returnToShell(false);
    resetTerminalModifiers();
    const socket = state.socket;
    if (socket && retainShell && socket.ready && socket.expiresAt > Date.now()) {
        clearInterval(socket.inventoryTimer);
        socket.element.hidden = true;
        state.parkedShells.set(socket.profile.id, socket);
    } else if (socket) disposeShell(socket);
    state.socket = null;
    terminal = null;
    fit = null;
    $('[data-host-trust]').close();
    state.connectionMessage = message;
    $('[data-terminal-label]').textContent = 'TERMINAL · DISCONNECTED';
    resetFiles();
    state.resources.clear();
    state.composeFilter = null;
    state.vmDetail = null;
    $('[data-compose-filter-bar]').hidden = true;
    $('[data-vm-inventory]').hidden = false;
    $('[data-vm-details]').hidden = true;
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
const sendTerminalInput = (socket, input) => {
    if (socket?.ready && !socket.disposed)
        socket.send(input).catch((error) => toast(String(error)));
};
const terminalInput = (input) => sendTerminalInput(state.vmConsole ?? state.socket, input);
const bindTerminal = (instance, getSocket) => {
    instance.onData((input) => {
        const socket = getSocket();
        if (instance === activeTerminal()) {
            if (state.terminalModifiers.ctrl && input.length === 1) {
                const code = input.toUpperCase().charCodeAt(0);
                if (code >= 64 && code <= 95) input = String.fromCharCode(code - 64);
            }
            if (state.terminalModifiers.alt) input = `\x1b${input}`;
            resetTerminalModifiers();
        }
        for (let offset = 0; offset < input.length; offset += 65536)
            sendTerminalInput(socket, { kind: 'text', input: input.slice(offset, offset + 65536) });
    });
    instance.onBinary((input) => sendTerminalInput(getSocket(), {
        kind: 'binary', input: Array.from(input, (byte) => byte.charCodeAt(0)),
    }));
    instance.onResize(({ cols, rows }) => sendTerminalInput(getSocket(), { kind: 'resize', cols, rows }));
};
bindTerminal(vmTerminal, () => state.vmConsole);
const createShell = (profile) => {
    const terminal = makeTerminal();
    const fit = new FitAddon();
    const element = document.createElement('div');
    element.className = 'terminal-surface';
    $('[data-terminal]').append(element);
    terminal.loadAddon(fit);
    terminal.open(element);
    const socket = { profile, terminal, fit, element };
    bindTerminal(terminal, () => socket);
    return socket;
};
const fitTerminal = () => {
    if (state.view !== 'terminal') return;
    if (window.visualViewport) {
        $('[data-screen="terminal"]').style.setProperty(
            '--terminal-viewport', `${window.visualViewport.height}px`,
        );
    }
    (state.vmConsole ? vmFit : fit).fit();
};
window.addEventListener('resize', fitTerminal);
window.visualViewport?.addEventListener('resize', fitTerminal);

const openTerminal = () => {
    if (!connected()) return;
    showView('terminal');
};
const openVmConsole = async (name) => {
    if (!connected() || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name)) {
        toast('Invalid virtual machine name.');
        return;
    }
    returnToShell();
    const hostSocket = state.socket;
    const console = {};
    state.vmConsole = console;
    vmTerminal.reset();
    $('[data-terminal]').hidden = true;
    $('[data-vm-terminal]').hidden = false;
    $('[data-terminal-shell]').hidden = false;
    $('[data-terminal-label]').textContent = `VM CONSOLE · ${name}`;
    showView('terminal');
    const receive = (event) => {
        if (state.vmConsole !== console || state.socket !== hostSocket) return;
        if (event.kind === 'ready') {
            console.ready = true;
            vmFit.fit();
            vmTerminal.focus();
        } else if (event.kind === 'output') {
            vmTerminal.write(Uint8Array.from(atob(event.data), (byte) => byte.charCodeAt(0)));
        } else if (event.kind === 'error') {
            vmTerminal.writeln(`\r\n${event.message}`);
        } else if (event.kind === 'closed') {
            console.ready = false;
            vmTerminal.writeln('\r\nVM console closed. Return to the SSH shell to continue.');
        }
    };
    Object.assign(console, nativeTerminal(selectedProfile(), terminal.cols, terminal.rows, receive, name));
    try {
        await console.start();
    } catch (error) {
        if (state.vmConsole === console) vmTerminal.writeln(`\r\n${error.message ?? String(error)}`);
    }
};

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
    const label = $('[data-terminal-label]');
    const showWorkspace = (socket) => {
        label.textContent = `TERMINAL · ${profile.name}`;
        state.connectionMessage = `Connected to ${profile.name}.`;
        render();
        showView('terminal');
        refreshInventories();
        socket.inventoryTimer = setInterval(refreshInventories, 60000);
    };
    const parked = state.parkedShells.get(profile.id);
    if (parked && parked.expiresAt > Date.now()) {
        state.parkedShells.delete(profile.id);
        state.socket = parked;
        attachShell(parked);
        showWorkspace(parked);
        return;
    }
    if (parked) disposeShell(parked);
    const socket = createShell(profile);
    attachShell(socket);
    const receive = (event) => {
        if (socket.disposed) return;
        if (event.kind === 'ready') {
            socket.ready = true;
            showWorkspace(socket);
        } else if (event.kind === 'output') {
            socket.terminal.write(Uint8Array.from(atob(event.data), (byte) => byte.charCodeAt(0)));
        } else if (event.kind === 'error') {
            socket.error = event.message;
            socket.terminal.writeln('\r\n' + event.message);
        } else if (event.kind === 'closed') {
            if (state.socket === socket) {
                clearHost(socket.error || `Connection to ${profile.name} closed.`);
            } else {
                disposeShell(socket);
                render();
            }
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
            socket.profile = profile;
        }
        Object.assign(
            socket,
            nativeTerminal(profile, socket.terminal.cols, socket.terminal.rows, receive),
        );
        await socket.start();
    } catch (error) {
        if (state.socket === socket) {
            clearHost(error.message ?? String(error));
        }
    }
};
const resourceActions = new WeakMap();
const resourceItems = new WeakMap();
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
                (!state.composeFilter || item.composeDirectory === `/opt/services/${state.composeFilter}`) &&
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
        const name = $('[data-resource-name]', row);
        name.textContent = item.name;
        if (view === 'compose' || view === 'vms') {
            const link = document.createElement('button');
            link.type = 'button';
            link.className = 'secondary';
            link.textContent = item.name;
            resourceItems.set(link, { view, item });
            name.replaceWith(link);
        }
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
const showVmDetails = async (name) => {
    if (!connected()) return;
    state.vmDetail = name;
    const socket = state.socket;
    $('[data-vm-inventory]').hidden = true;
    $('[data-vm-details]').hidden = false;
    $('[data-vm-name]').textContent = name;
    const output = $('[data-vm-statistics]');
    output.textContent = 'Loading statistics…';
    try {
        const result = await operate(selectedProfile(), { action: 'vm.details', name });
        if (state.socket === socket && state.vmDetail === name)
            output.textContent = result.output || 'No statistics available.';
    } catch (error) {
        if (state.socket === socket && state.vmDetail === name)
            output.textContent = `Could not load statistics: ${error.message ?? String(error)}`;
    }
};
const vmForceAction = async (button, action, label) => {
    const name = state.vmDetail;
    if (!connected() || !name || !confirm(`${label} ${name}? This may cause data loss.`)) return;
    const socket = state.socket;
    button.disabled = true;
    try {
        await operate(selectedProfile(), { action, name });
        if (state.socket === socket && state.vmDetail === name) {
            toast(`${label} completed.`);
            showVmDetails(name);
            loadInventory('vms');
        }
    } catch (error) {
        if (state.socket === socket) toast(error.message ?? String(error));
    } finally {
        button.disabled = false;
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
const loadNginx = async () => {
    if (!connected()) return;
    const socket = state.socket;
    const tab = state.nginxTab;
    const list = $('[data-nginx-list]');
    list.textContent = 'Loading…';
    try {
        const paths = tab === 'sites'
            ? ['/etc/nginx/sites-enabled', '/etc/nginx/sites-available']
            : ['/etc/nginx/templates'];
        const results = await Promise.allSettled(paths.map((path) =>
            operate(selectedProfile(), { action: 'files.list', path }),
        ));
        if (socket !== state.socket || tab !== state.nginxTab) return;
        const directories = results.filter((result) => result.status === 'fulfilled').map((result) => result.value);
        if (!directories.length) throw results[0].reason;
        const entries = directories.flatMap((data) => data.entries
            .filter((entry) => entry.type === 'file')
            .map((entry) => ({ name: entry.name, path: `${data.path.replace(/\/$/, '')}/${entry.name}` })));
        list.replaceChildren();
        if (!entries.length) list.textContent = 'No configuration files found.';
        entries.sort((a, b) => a.path.localeCompare(b.path)).forEach((entry) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'file-entry';
            button.dataset.nginxFile = entry.path;
            button.textContent = tab === 'sites' ? entry.path : entry.name;
            list.append(button);
        });
    } catch (error) {
        if (socket === state.socket && tab === state.nginxTab)
            list.textContent = `Could not list configurations: ${error.message ?? String(error)}`;
    }
};
const updateEditorViewport = () => {
    const viewport = window.visualViewport;
    const panel = $('[data-file-editor]');
    if (viewport && window.matchMedia('(max-width: 800px)').matches) {
        panel.style.top = `${viewport.offsetTop}px`;
        panel.style.height = `${viewport.height}px`;
    } else {
        panel.style.removeProperty('top');
        panel.style.removeProperty('height');
    }
};
window.visualViewport?.addEventListener('resize', updateEditorViewport);
window.visualViewport?.addEventListener('scroll', updateEditorViewport);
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
            const panel = $('[data-file-editor]');
            panel.hidden = false;
            if (!panel.open) panel.showModal();
            updateEditorViewport();
            editor.refresh();
            editor.focus();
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
    if (actionName === 'nginx.list') {
        await loadNginx();
        return;
    }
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
        if (state.socket === socket) {
            const output = $('[data-output]', screen);
            output.textContent = data.output;
            output.hidden = false;
        }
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
$('[data-file-editor]').addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!state.fileRequest && canCloseFile()) closeFile();
});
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
    if (button.matches('[data-view]')) {
        if (button.dataset.view === 'docker' && state.composeFilter) {
            state.composeFilter = null;
            $('[data-compose-filter-bar]').hidden = true;
            renderInventory('docker');
        }
        showView(button.dataset.view);
    }
    if (button.matches('[data-terminal-modifier]')) {
        const modifier = button.dataset.terminalModifier;
        state.terminalModifiers[modifier] = !state.terminalModifiers[modifier];
        button.setAttribute('aria-pressed', String(state.terminalModifiers[modifier]));
        activeTerminal().focus();
    }
    if (button.matches('[data-terminal-key]')) {
        const key = button.dataset.terminalKey;
        const arrows = { up: 'A', down: 'B', right: 'C', left: 'D' };
        if (arrows[key]) {
            const { ctrl, alt } = state.terminalModifiers;
            const modifier = 1 + (alt ? 2 : 0) + (ctrl ? 4 : 0);
            const prefix = modifier > 1
                ? `\x1b[1;${modifier}`
                : activeTerminal().modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[';
            terminalInput({ kind: 'text', input: prefix + arrows[key] });
            resetTerminalModifiers();
        } else {
            activeTerminal().input({ escape: '\x1b', tab: '\t' }[key], true);
        }
        activeTerminal().focus();
    }
    if (button.matches('[data-terminal-scroll]')) {
        activeTerminal().scrollPages(button.dataset.terminalScroll === 'up' ? -1 : 1);
    }
    if (button.matches('[data-menu]')) {
        button.setAttribute(
            'aria-expanded',
            String(document.body.classList.toggle('menu-open')),
        );
    }
    if (button.matches('[data-add]') && state.view === 'overview') {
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
    const resourceItem = resourceItems.get(button);
    if (resourceItem?.view === 'compose') {
        state.composeFilter = resourceItem.item.name;
        $('[data-compose-filter-label]').textContent = `Containers in ${resourceItem.item.name}`;
        $('[data-compose-filter-bar]').hidden = false;
        $('[data-container-search]').value = '';
        $('[data-container-filter]').value = '';
        showView('docker');
        renderInventory('docker');
    }
    if (resourceItem?.view === 'vms') showVmDetails(resourceItem.item.name);
    if (button.matches('[data-compose-back]')) {
        state.composeFilter = null;
        $('[data-compose-filter-bar]').hidden = true;
        showView('compose');
    }
    if (button.matches('[data-vm-back]')) {
        state.vmDetail = null;
        $('[data-vm-details]').hidden = true;
        $('[data-vm-inventory]').hidden = false;
        loadInventory('vms');
    }
    if (button.matches('[data-vm-refresh]') && state.vmDetail) showVmDetails(state.vmDetail);
    if (button.matches('[data-vm-reset]')) vmForceAction(button, 'vm.reset', 'Force reset');
    if (button.matches('[data-vm-destroy]')) vmForceAction(button, 'vm.destroy', 'Force shutdown');
    if (button.matches('[data-vm-console]') && state.vmDetail) {
        openVmConsole(state.vmDetail);
    }
    if (button.matches('[data-terminal-shell]')) returnToShell();
    const resource = resourceActions.get(button);
    if (resource)
        runResourceAction(resource.view, resource.operation, resource.item);
    if (button.matches('[data-operation]')) action(button);
    if (button.matches('[data-file-path-edit]')) {
        button.hidden = true;
        $('[data-file-path-form]').hidden = false;
        $('[data-file-path]').focus();
        $('[data-file-path]').select();
    }
    if (button.matches('[data-file-undo]')) editor.undo();
    if (button.matches('[data-nginx-tab]')) {
        state.nginxTab = button.dataset.nginxTab;
        $$('[data-nginx-tab]').forEach((tab) => tab.setAttribute('aria-selected', String(tab === button)));
        loadNginx();
    }
    if (button.matches('[data-nginx-file]')) {
        await editFile('files.read', button.dataset.nginxFile, button);
    }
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
            clearHost('', true);
        } else if (state.socket?.expiresAt && state.socket.expiresAt <= Date.now()) {
            clearHost();
        }
        state.active = profile.id;
        if (connected()) openTerminal();
        else connect();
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
    if (form.matches('[data-file-path-form]')) {
        await browseDirectory($('[data-file-path]').value);
        form.hidden = true;
        $('[data-file-path-edit]').hidden = false;
        return;
    }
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
