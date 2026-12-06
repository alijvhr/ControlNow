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

import { native, operate, terminal as nativeTerminal } from './host.js';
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
    hash: null,
    filePath: null,
    fileHost: null,
    directory: '/',
    fileVersion: 0,
    savedContent: '',
};
const names = {
    overview: 'Overview',
    terminal: 'Terminal',
    docker: 'Docker & Compose',
    files: 'Files',
    vms: 'Virtual machines',
    nginx: 'Nginx',
    firewall: 'Firewall',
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
    const active = state.profiles.find(
        (profile) => profile.id === state.active,
    );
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
            profile.id === state.active ? 'SELECTED' : 'SELECT SERVER';
        card.classList.toggle('selected', profile.id === state.active);
        list.append(card);
    });
};
const applyProfiles = (profiles) => {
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
                'fingerprint',
                'auth',
                'secret',
                'passphrase',
            ].some((key) => before[key] !== after[key]))
    ) {
        clearHost();
    }
    state.profiles = profiles;
    state.active = after?.id ?? profiles[0]?.id ?? null;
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
const resetFiles = () => {
    state.hash = null;
    state.filePath = null;
    state.fileHost = null;
    state.directory = '/';
    state.fileVersion++;
    state.savedContent = '';
    $('[data-file-path]').value = '/';
    editor.setValue('');
    editor.clearHistory();
    $('[data-file-list]').replaceChildren();
};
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
    if (view === 'terminal') setTimeout(() => fit.fit(), 0);
    if (view === 'files') setTimeout(() => editor.refresh(), 0);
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
const clearHost = () => {
    state.socket?.close().catch(() => {});
    state.socket = null;
    terminal.clear();
    terminal.reset();
    $('[data-terminal-label]').textContent = 'TERMINAL · DISCONNECTED';
    resetFiles();
    $$('[data-output]').forEach((output) => {
        output.textContent = 'Select an action to load data for this server.';
    });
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
const connect = async () => {
    if (!native) return needNative();
    const profile = state.profiles.find(
        (profile) => profile.id === state.active,
    );
    if (!profile) return toast('Select a server first.');
    state.socket?.close().catch(() => {});
    terminal.clear();
    fit.fit();
    const label = $('[data-terminal-label]');
    const socket = nativeTerminal(
        profile,
        terminal.cols,
        terminal.rows,
        (event) => {
            if (state.socket !== socket) return;
            if (event.kind === 'ready') {
                socket.ready = true;
                label.textContent = 'TERMINAL · CONNECTED';
                terminal.focus();
            } else if (event.kind === 'output') {
                terminal.write(
                    Uint8Array.from(atob(event.data), (byte) =>
                        byte.charCodeAt(0),
                    ),
                );
            } else if (event.kind === 'error') {
                terminal.writeln('\r\n' + event.message);
            } else if (event.kind === 'closed') {
                state.socket = null;
                label.textContent = 'TERMINAL · DISCONNECTED';
            }
        },
    );
    state.socket = socket;
    label.textContent = 'TERMINAL · CONNECTING';
    try {
        await socket.start();
    } catch (error) {
        if (state.socket === socket) {
            state.socket = null;
            label.textContent = 'TERMINAL · DISCONNECTED';
            toast(String(error));
        }
    }
};
const action = async (button) => {
    if (!native) return needNative();
    if (!state.active) return toast('Select a server first.');
    const host = state.active;
    const screen = button.closest('[data-screen]');
    const actionName = button.dataset.operation;
    const args = {};
    if (
        actionName === 'files.read' &&
        state.filePath &&
        editor.getValue() !== state.savedContent &&
        !confirm('Discard unsaved changes?')
    )
        return;
    $$('[data-arg]', screen).forEach((input) => {
        if (input.value)
            args[input.dataset.arg] =
                input.type === 'number' ? Number(input.value) : input.value;
    });
    if (actionName.startsWith('docker.') && args.target) {
        args.container = args.target;
        delete args.target;
    }
    if (actionName.startsWith('vm.') && args.target) {
        args.name = args.target;
        delete args.target;
    }
    if (actionName.startsWith('files.')) {
        args.path = $('[data-file-path]').value;
        if (actionName === 'files.write') {
            if (!state.hash || state.fileHost !== host)
                return toast('Open the file before saving it.');
            args.path = state.filePath;
            args.content = editor.getValue();
            args.expectedHash = state.hash;
        }
    }
    const fileVersion = ['files.read', 'files.write'].includes(actionName)
        ? ++state.fileVersion
        : null;
    button.disabled = true;
    try {
        const profile = state.profiles.find((profile) => profile.id === host);
        const data = await operate(profile, { action: actionName, ...args });
        if (
            state.active !== host ||
            (fileVersion !== null && fileVersion !== state.fileVersion)
        )
            return;
        if (actionName === 'files.list') {
            showEntries(data);
            $('[data-file-path]').value = data.path;
            return;
        }
        if (actionName === 'files.read') {
            editor.setOption('mode', editorMode(data.path));
            editor.setOption(
                'lineSeparator',
                /^[^\r\n]*\r\n/.test(data.content) ? '\r\n' : null,
            );
            editor.setValue(data.content);
            editor.clearHistory();
            state.hash = data.hash;
            state.filePath = data.path;
            state.fileHost = host;
            state.savedContent = editor.getValue();
            $('[data-file-path]').value = data.path;
        }
        if (actionName === 'files.write') {
            state.hash = data.hash;
            state.savedContent = args.content;
            toast('File saved.');
        }
        const output = $('[data-output]', screen);
        if (output)
            output.textContent =
                data.output ??
                (data.entries
                    ? JSON.stringify(data.entries, null, 2)
                    : actionName === 'files.read'
                      ? `Opened ${data.path}`
                      : `Saved ${data.path}`);
    } catch (error) {
        toast(error.message ?? String(error));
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
};
document.addEventListener('change', (event) => {
    const form = event.target.closest('[data-profile-form]');
    if (form && event.target === form.elements.auth) syncAuthFields(form);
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
    if (button.matches('[data-terminal-connect]')) connect();
    if (button.matches('[data-operation]')) action(button);
    if (button.matches('[data-file-parent]')) {
        const parent = state.directory.replace(/\/[^/]+\/?$/, '') || '/';
        $('[data-file-path]').value = parent;
        action($('[data-operation="files.list"]'));
    }
    if (button.matches('[data-file-entry]')) {
        const path = `${state.directory.replace(/\/$/, '')}/${button.dataset.fileEntry}`;
        $('[data-file-path]').value = path;
        action(
            $(
                `[data-operation="files.${button.dataset.fileType === 'directory' ? 'list' : 'read'}"]`,
            ),
        );
    }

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
        if (state.active !== profile.id) {
            if (
                state.filePath &&
                editor.getValue() !== state.savedContent &&
                !confirm('Discard unsaved changes?')
            )
                return;
            clearHost();
        }
        state.active = profile.id;
        render();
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
    event.preventDefault();
    const form = event.target;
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
        const credential = fields.get(
            payload.auth === 'key' ? 'privateKey' : 'secret',
        );
        const previous = state.profiles.find((profile) => profile.id === id);
        const retargeted =
            previous &&
            ['host', 'port', 'username', 'fingerprint', 'auth'].some(
                (key) => previous[key] !== payload[key],
            );
        payload.secret = credential || (!retargeted && previous?.secret);
        if (payload.auth === 'key' && !fields.get('clearPassphrase')) {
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
                !/^SHA256:[A-Za-z0-9+/]{43}$/.test(payload.fingerprint)
            ) {
                throw new Error(
                    'Enter the server details and its OpenSSH SHA256 fingerprint.',
                );
            }
            if (!payload.secret)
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
