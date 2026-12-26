/* Contract: local profiles and direct native SSH with optional credential sync. */
import './style.css';
import '@xterm/xterm/css/xterm.css';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { canReconnect, nextAttempt, reconnectDelay } from './reconnect.js';
import { createFileEditor, editorMode } from './file-editor.js';
import { manageDetachedFiles } from './detached-files.js';
import './external-links.js';
import './app-version.js';

import {
    hostFingerprint,
    native,
    operate,
    terminal as nativeTerminal,
} from './host.js';
import { initializeUpdates } from './updates.js';
import { trackActivity } from './activity.js';
import { exit, onBackButtonPress } from '@tauri-apps/api/app';
import { mountBiometricLock } from './biometric.js';
import { mountPanel, panelMode } from './panel.js';
import { showFilePreview } from './file-preview.js';
import { openTerminalSnippets } from './terminal-snippets.js';
import { readClipboardText, writeClipboardText } from './clipboard.js';
import { terminalTheme } from './terminal-theme.js';
import { bindTouchSelection } from './terminal-selection.js';
import * as ui from './ui.js';
import { hydrateIcons, icon } from './icons.js';
import { btn, dot, el, empty, ib, makeTable, pill, tr } from './views/kit.js';
import { mountHostView } from './views/host.js';
import { mountDockerView } from './views/docker.js';
import { mountLogTerminal } from './views/log-terminal.js';
import { mountFileExplorer } from './views/file-explorer.js';
import { archiveType } from './file-operations.js';
import { mountFileBulk } from './views/file-bulk.js';
import { mountJournalView, mountSystemdView } from './views/systemd.js';
import { mountCronView } from './views/cron.js';
import { mountProcessesView } from './views/processes.js';
import { mountNginxLogs } from './views/nginx-logs.js';
import { mountDnconfig } from './views/dnconfig.js';
import { parseUfwImport } from './firewall-rule.js';
import { mountCiView } from './views/ci.js';
import { openVmHardware } from './views/vm-config.js';
import { mountSshKeys, resolveSshKey } from './ssh-keys.js';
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
const desktop = native && /Linux|Windows/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);
const state = {
    profiles: [],
    sshKeys: [],
    active: null,
    view: 'servers',
    socket: null,
    connectionMessage: '',
    parkedShells: new Map(),
    terminalModifiers: { ctrl: false, alt: false },
    resources: new Map(),
    hash: null,
    filePath: null,
    fileHost: null,
    directory: '/',
    directoryEntries: [],
    directoryRequest: null,
    fileRequest: null,
    filePreview: null,
    nginxTab: 'sites',
    pendingView: null,
    directoryLoaded: false,
    vmDetail: null,
    savedContent: '',
    ci: false,
};
const names = {
    servers: 'Servers',
    host: 'Overview',
    docker: 'Docker',
    compose: 'Compose',
    terminal: 'Terminal',
    files: 'Files',
    vms: 'Machines',
    nginx: 'Nginx',
    dnconfig: 'dnconfig',
    ci: 'CI webhooks',
    processes: 'Task manager',
    systemd: 'Systemd',
    cron: 'Cron jobs',
    journal: 'Journal',
    firewall: 'Firewall',
    prefs: 'Settings',
};
const pageIcons = {
    host: 'gauge', servers: 'server', docker: 'container', compose: 'layers', terminal: 'square-terminal',
    files: 'folder', vms: 'monitor', nginx: 'globe', firewall: 'shield', prefs: 'settings',
    processes: 'cpu', systemd: 'list-checks', cron: 'clock', journal: 'scroll-text', dnconfig: 'settings-2', ci: 'webhook',
};
const inventories = {
    compose: 'compose.list',
    vms: 'vm.list',
    firewall: 'firewall.status',
};
const connected = () => Boolean(state.active && state.socket?.ready);
const visibleView = (view) =>
    !(view === 'servers' && (panelMode || (desktop && state.socket))) &&
    (view !== 'ci' || state.ci) &&
    (['servers', 'prefs'].includes(view) || connected());
const selectedProfile = () =>
    state.panelProfile ?? resolveSshKey(state.profiles.find((profile) => profile.id === state.active), state.sshKeys);
const toast = ui.toast;
const setIcon = (button, name) => button.querySelector('svg')?.replaceWith(icon(name));
const renderConnection = () => {
    $$('[data-view]').forEach((button) => {
        const view = button.dataset.view;
        button.hidden = !visibleView(view);
    });
    $('.bnav').hidden = !connected();
    $('[data-app]').toggleAttribute('data-connected', connected());
    $('[data-disconnect]').hidden = panelMode || !state.socket;
    const profile = selectedProfile();
    const tone = connected() && !state.socket.lost ? 'ok' : state.socket ? 'warn' : '';
    $$('[data-server-dot]').forEach((dot) => {
        dot.className = `dot ${tone}`.trim();
    });
    $$('[data-server-name]').forEach((name) => {
        name.textContent = profile?.name ?? 'No server';
    });
    $('[data-server-status]').textContent = !profile ? '' : state.socket?.reconnect ? 'reconnecting…' : state.socket?.lost ? 'connection lost' : connected() ? 'connected' : state.socket ? 'connecting…' : 'offline';
    $('[data-server-address]').textContent = profile ? `${profile.username}@${profile.host}` : '';
    const status = $('[data-server-connection]');
    if (status.textContent !== state.connectionMessage)
        status.textContent = state.connectionMessage;
};
const authLabels = { password: 'Password', key: 'Private key' };
const render = () => {
    const list = $('[data-server-list]');
    list.replaceChildren();
    const query = $('[data-server-search]').value.trim().toLowerCase();
    $('[data-server-count]').textContent = state.profiles.length;
    $('[data-empty]').hidden = state.profiles.length > 0;
    state.profiles
        .filter((profile) => `${profile.name} ${profile.host}`.toLowerCase().includes(query))
        .forEach((profile) => {
            const card = $('[data-server-template]').content.firstElementChild.cloneNode(true);
            card.dataset.id = profile.id;
            $('[data-card-name]', card).textContent = profile.name;
            $('[data-server-addr]', card).textContent = `${profile.username}@${profile.host}:${profile.port}`;
            $('[data-server-auth]', card).textContent = profile.keyId
                ? state.sshKeys.find((key) => key.id === profile.keyId)?.name ?? 'Missing SSH key'
                : authLabels[profile.auth] ?? profile.auth;
            $('[data-server-tmux]', card).hidden = !profile.persistent;
            const label =
                profile.id === state.active
                    ? connected()
                        ? 'Connected'
                        : state.socket
                          ? 'Connecting'
                          : 'Reconnect'
                    : state.parkedShells.has(profile.id) ? 'Connected' : 'Connect';
            const badge = $('[data-server-badge]', card);
            badge.textContent = label;
            badge.classList.toggle('ok', label === 'Connected');
            badge.classList.toggle('warn', label === 'Connecting');
            $('[data-card-dot]', card).classList.toggle('ok', label === 'Connected');
            $('[data-card-dot]', card).classList.toggle('warn', label === 'Connecting');
            $('[data-server-open]', card).textContent = label === 'Connected' ? 'Open' : label;
            $('[data-server-act="open"]', card).disabled = label === 'Connecting';
            hydrateIcons(card);
            card.classList.toggle('selected', profile.id === state.active);
            list.append(card);
        });
    if (state.profiles.length) {
        if (!list.children.length) list.append(el('p', { class: 'dim', text: 'No servers match.' }));
        list.append(el('button', { type: 'button', class: 'card empty addcard', 'data-add': true }, icon('plus'), el('b', { text: 'Add server' }), el('span', { text: 'SSH key or password' })));
    }
    renderConnection();
};
const connectionChanged = (before, after, socket) =>
    !after ||
    ['host', 'port', 'username', 'auth', 'secret', 'passphrase', 'keyId', 'missingKey', 'persistent']
        .some((key) => before[key] !== after[key]) ||
    (before.fingerprint !== after.fingerprint &&
        (!after.fingerprint || after.fingerprint !== socket?.approvedFingerprint));
const applyProfiles = (profiles, sshKeys) => {
    const keysChanged = JSON.stringify(sshKeys) !== JSON.stringify(state.sshKeys);
    if (!keysChanged && JSON.stringify(profiles) === JSON.stringify(state.profiles)) return;
    const before = selectedProfile();
    const after = resolveSshKey(profiles.find((profile) => profile.id === state.active), sshKeys);
    if (before && connectionChanged(before, after, state.socket)) clearHost();
    for (const [id, socket] of state.parkedShells) {
        const next = resolveSshKey(profiles.find((profile) => profile.id === id), sshKeys);
        if (connectionChanged(socket.profile, next, socket)) disposeShell(socket);
    }
    state.profiles = profiles;
    state.sshKeys = sshKeys;
    state.active = after?.id ?? null;
    renderSshKeys(sshKeys, profiles);
    if (keysChanged && $('[data-profile-dialog]').open) {
        const form = $('[data-profile-form]');
        renderKeyOptions(form, form.elements.keyId.value);
        syncAuthFields(form);
    }
    render();
};
const editor = createFileEditor($('[data-file-content]'));
const editorHost = () => {
    const profile = selectedProfile();
    return JSON.stringify(profile && [profile.id, profile.host, profile.port, profile.username,
        state.socket?.approvedFingerprint ?? profile.fingerprint]);
};
let detaching = false;
const closeFile = () => {
    state.hash = null;
    state.filePath = null;
    state.fileHost = null;
    state.savedContent = '';
    state.filePreview?.dispose();
    state.filePreview = null;
    const panel = $('[data-file-editor]');
    panel.close();
    panel.hidden = true;
    $('[data-file-name]').textContent = '';
    editor.clearSearch();
    editor.setValue('');
    editor.clearHistory();
};
const resetFiles = () => {
    closeFile();
    fileExplorer.reset();
    state.directory = '/';
    state.directoryEntries = [];
    state.directoryRequest = null;
    state.fileRequest = null;
    state.directoryLoaded = false;
    $('[data-file-path]').value = '/';
    const filter = $('[data-file-filter]');
    filter.value = '';
    filter.removeAttribute('aria-activedescendant');
    filter.removeAttribute('aria-controls');
    filter.setAttribute('aria-expanded', 'false');
    fileActive = null;
    renderCrumbs('/');
    $('[data-file-list]').replaceChildren();
    fileBulk.reset();
};
const canCloseFile = async () => !detaching && (
    !state.filePath ||
    Boolean(state.filePreview) ||
    editor.getValue() === state.savedContent ||
    ui.confirmAction({
        title: 'Discard unsaved changes?',
        message: 'The file has edits that have not been saved.',
        confirmLabel: 'Discard',
    })
);
const detachedFiles = native && /Linux|Windows/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent) ?
    manageDetachedFiles({
        beforeClose: () => !state.fileRequest && canCloseFile(),
        notify: toast,
        save: ({ host, path, hash }, content) => {
            if (!connected() || host !== editorHost())
                throw new Error('Reconnect to this file’s server in the main window before saving.');
            return operate(selectedProfile(), { action: 'files.write', path, content, expectedHash: hash });
        },
    }) : null;
const detachFile = async (button) => {
    if (!detachedFiles || !connected() || !state.hash || state.filePreview || detaching || state.fileRequest) return;
    const { filePath: path, hash, savedContent, socket } = state;
    const selections = editor.listSelections();
    const primarySelection = selections.findIndex(({ anchor, head }) =>
        sameEditorPosition(anchor, editor.getCursor('anchor')) &&
        sameEditorPosition(head, editor.getCursor('head')));
    detaching = true;
    button.disabled = true;
    editor.setOption('readOnly', true);
    try {
        await detachedFiles.open({
            host: editorHost(), path, hash,
            snapshot: {
                path,
                savedContent,
                content: editor.getValue(),
                lineSeparator: editor.getOption('lineSeparator'),
                history: editor.getHistory(),
                selections,
                primarySelection,
                scroll: editor.getScrollInfo(),
            },
        });
        if (state.socket === socket && state.filePath === path) closeFile();
    } catch (error) {
        toast(error?.message ?? String(error));
    } finally {
        detaching = false;
        button.disabled = false;
        editor.setOption('readOnly', false);
    }
};
const sameEditorPosition = (left, right) => left.line === right.line && left.ch === right.ch;
const crumb = (label, path) => el('button', { type: 'button', 'data-file-dir': path, text: label });
const renderCrumbs = (path) => {
    const parts = path.split('/').filter(Boolean);
    const nav = $('[data-file-crumbs]');
    nav.replaceChildren(
        crumb('/', '/'),
        ...parts.flatMap((part, index) => [icon('chevron-right'), crumb(part, `/${parts.slice(0, index + 1).join('/')}`)]),
    );
    nav.scrollLeft = nav.scrollWidth;
};
const setPathEditing = (editing) => {
    $('[data-file-crumbs]').hidden = editing;
    $('[data-file-path-form]').hidden = !editing;
    $('[data-file-path-edit]').setAttribute('aria-pressed', String(editing));
    if (editing) {
        $('[data-file-path]').focus();
        $('[data-file-path]').select();
    }
};
const fileIcons = { directory: 'folder', file: 'file-text', symlink: 'link' };
const fileCols = [
    { label: 'Name', w: 'minmax(180px, 1fr)', icon: 'file', m: 1 },
    { label: 'Type', w: '110px' },
    { label: 'Size', w: '80px' },
    { label: '', w: '88px', m: 1 },
];
const fileParent = (path) => path.replace(/\/[^/]+\/?$/, '') || '/';
let fileActive = null; // name of the keyboard-highlighted row ('..' = parent)
const renderFileEntries = () => {
    if (!state.directoryLoaded) return;
    const list = $('[data-file-list]');
    const filter = $('[data-file-filter]');
    const query = filter.value.toLowerCase();
    const entries = state.directoryEntries.filter((entry) => entry.name.toLowerCase().includes(query));
    if (!query && state.directory !== '/') entries.unshift({ name: '..', type: 'parent' });
    if (!entries.some((entry) => entry.name === fileActive))
        fileActive = query ? entries.find(({ type }) => type === 'file' || type === 'directory')?.name ?? null : null;
    filter.removeAttribute('aria-activedescendant');
    filter.setAttribute('aria-expanded', String(entries.length > 0));
    if (!entries.length) {
        filter.removeAttribute('aria-controls');
        list.replaceChildren(empty('folder-open', query ? 'No matching files.' : 'This directory is empty.'));
        fileBulk.render();
        return;
    }
    const { root, tl } = makeTable(fileCols);
    tl.id = 'file-grid';
    filter.setAttribute('aria-controls', tl.id);
    tl.setAttribute('role', 'grid');
    tl.setAttribute('aria-label', 'Files');
    tl.firstChild.setAttribute('role', 'row');
    for (const cell of tl.firstChild.children) cell.setAttribute('role', 'columnheader');
    entries.forEach((entry, index) => {
        const parentRow = entry.type === 'parent';
        const openable = parentRow || ['directory', 'file'].includes(entry.type);
        // Precise du sizes override the ls size.
        const size = parentRow ? '' : fileExplorer.sizeFor(fileChild(state.directory, entry.name)) ?? entry.size ?? '';
        const detail = [parentRow ? 'parent' : entry.type, size].filter(Boolean).join(' · ');
        const name = el(openable ? 'button' : 'div', openable ? { class: 't1 file-entry-open', type: 'button', 'data-file-open': true, tabindex: '-1' } : { class: 't1' },
            el('span', { class: `fic${entry.type !== 'file' && entry.type !== 'symlink' ? ' dir' : ''}` }, icon(parentRow ? 'arrow-up' : fileIcons[entry.type] ?? 'file')),
            el('span', { text: entry.name }));
        const row = tr([
            el('div', { class: 'file-bulk-name' }, fileBulk.checkbox(entry),
                el('div', null, name, el('div', { class: 'msub' }, el('span', { text: detail })))),
            el('span', { class: 'dim', text: parentRow ? 'parent' : entry.type }),
            el('span', { class: 'dim', text: size }),
            el('div', { class: 'file-explorer-actions' },
                entry.type === 'file' ? ib('download', `Download ${entry.name}`, { 'data-file-download': entry.name }) : null,
                !parentRow && (openable || entry.type === 'symlink') ? fileExplorer.entryActions(entry) : null),
        ], fileCols, {
            'data-file-row': entry.name, id: `file-row-${index}`, role: 'row', 'aria-selected': String(entry.name === fileActive),
            ...(openable ? { 'data-file-entry': entry.name, 'data-file-type': entry.type } : {}),
        });
        for (const cell of row.children) cell.setAttribute('role', 'gridcell');
        if (entry.name === fileActive) {
            row.classList.add('sel');
            filter.setAttribute('aria-activedescendant', row.id);
        }
        tl.append(row);
    });
    list.replaceChildren(root);
    fileBulk.render();
};
const moveFileActive = (step) => {
    const rows = $$('[data-file-list] [data-file-entry]');
    if (!rows.length) return;
    const current = rows.findIndex((row) => row.getAttribute('aria-selected') === 'true');
    const next = rows[current < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, current + step))];
    fileActive = next.dataset.fileRow;
    $$('[data-file-list] [data-file-row]').forEach((row) => {
        row.setAttribute('aria-selected', String(row === next));
        row.classList.toggle('sel', row === next);
    });
    $('[data-file-filter]').setAttribute('aria-activedescendant', next.id);
    next.scrollIntoView({ block: 'nearest' });
};
const showEntries = (data) => {
    if (state.directory !== data.path) {
        $('[data-file-filter]').value = '';
        fileActive = null;
    }
    state.directory = data.path;
    state.directoryEntries = [...data.entries].sort(
        (a, b) =>
            (a.type === 'directory' ? 0 : 1) -
                (b.type === 'directory' ? 0 : 1) ||
            a.name.localeCompare(b.name),
    );
    renderCrumbs(data.path);
    setPathEditing(false);
    renderFileEntries();
};
let fabHandler = null;
const syncActions = () => {
    const hasActions = $('[data-page-actions]').children.length > 0;
    $('[data-actions-sep]').hidden = !hasActions;
    $('[data-appbar-actions]').hidden = !hasActions || Boolean(fabHandler);
};
const setPageActions = (nodes = []) => {
    $('[data-page-actions]').replaceChildren(...nodes);
    syncActions();
};
const setFab = (spec) => {
    const fab = $('[data-fab]');
    fabHandler = spec?.onClick ?? null;
    fab.hidden = !spec;
    fab.replaceChildren(...(spec ? [icon(spec.icon)] : []));
    fab.setAttribute('aria-label', spec?.label ?? '');
    fab.title = spec?.label ?? '';
    $('[data-app]').toggleAttribute('data-has-fab', Boolean(spec));
    syncActions();
};
const openProfileDialog = (profile) => {
    const form = $('[data-profile-form]');
    form.reset();
    form.elements.id.value = '';
    Object.entries(profile ?? {}).forEach(([key, value]) => {
        if (form.elements[key] && !['secret', 'passphrase', 'keyId'].includes(key)) {
            if (form.elements[key].type === 'checkbox')
                form.elements[key].checked = Boolean(value);
            else form.elements[key].value = value;
        }
    });
    renderKeyOptions(form, profile?.keyId);
    syncAuthFields(form);
    $('[data-dialog-title]').textContent = profile ? 'Edit server' : 'Add a server';
    $('[data-profile-error]').textContent = '';
    $('[data-profile-dialog]').showModal();
};
const views = {};
const refreshAction = () => ib('refresh-cw', 'Refresh', { 'data-page-act': 'refresh' });
const pageSetups = {
    servers: () => {
        setPageActions([btn('plus', 'Add server', { 'data-add': true }, 'pri')]);
        setFab({ icon: 'plus', label: 'Add server', onClick: () => openProfileDialog() });
    },
    compose: () => setPageActions([refreshAction()]),
    vms: () => setPageActions([refreshAction()]),
    files: () => {
        if ($('[data-file-explorer]').hidden) setFab({ icon: 'plus', label: 'New file or directory', onClick: () => ui.openMenu({
            title: 'Create',
            items: [
                { label: 'New file', icon: 'file-plus', onSelect: () => openNewFile() },
                { label: 'New directory', icon: 'folder-plus', onSelect: () => openNewDirectory() },
            ],
        }) });
    },
    nginx: () => setPageActions([
        refreshAction(),
        btn('circle-check', 'Test config', { 'data-page-act': 'nginx-test' }),
        btn('rotate-cw', 'Reload', { 'data-page-act': 'nginx-reload' }),
        btn('lock', 'Set up SSL', { 'data-page-act': 'nginx-ssl' }),
        btn('plus', 'New site', { 'data-page-act': 'nginx-new' }, 'pri'),
    ]),
    cron: () => {
        setPageActions([refreshAction(), btn('plus', 'Add job', { 'data-page-act': 'cron-add' }, 'pri')]);
        setFab({ icon: 'plus', label: 'Add job', onClick: () => views.cron.openAdd() });
    },
    firewall: () => {
        setPageActions([
            refreshAction(),
            btn('download', 'Export', { 'data-page-act': 'firewall-export' }),
            btn('upload', 'Import', { 'data-page-act': 'firewall-import' }),
            btn('plus', 'Add rule', { 'data-page-act': 'firewall-add' }, 'pri'),
        ]);
        setFab({ icon: 'plus', label: 'Add rule', onClick: () => openRuleSheet() });
    },
};
const showView = (view) => {
    if (!visibleView(view)) return;
    const socket = state.socket;
    if (socket && view !== 'servers') {
        clearTimeout(socket.idleTimer);
        socket.expiresAt = null;
    }
    if (socket && view === 'servers' && state.view !== 'servers') {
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
    const previous = state.view;
    if (previous === 'terminal' && view !== previous) $('[data-terminal-new]').open = false;
    if (previous !== view) views[previous]?.hide?.();
    state.view = view;
    $('[data-app]').dataset.activeView = view;
    $$('[data-screen]').forEach((screen) => {
        screen.hidden = screen.dataset.screen !== view;
    });
    $$('[data-view]').forEach((button) => {
        if (button.dataset.view === view)
            button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
    });
    const more = $('[data-more]');
    if (['host', 'docker', 'terminal', 'files'].includes(view)) more.removeAttribute('aria-current');
    else more.setAttribute('aria-current', 'page');
    $('[data-page-name]').textContent = names[view];
    setPageActions([]);
    setFab(null);
    pageSetups[view]?.();
    if (view !== 'terminal') $('.app').style.removeProperty('--app-height');
    if (previous !== view) views[view]?.show?.();
    if (view === 'terminal')
        setTimeout(() => {
            if (state.view !== 'terminal') return;
            fitTerminal();
            if (panelMode && activeTerminalSocket() === state.socket) state.socket?.restartShell?.();
        }, 0);
    if (view === 'files') {
        if (!state.directoryLoaded && !state.directoryRequest)
            browseDirectory(state.directory);
        if (state.filePath && !state.filePreview) setTimeout(() => editor.refresh(), 0);
    }
    if (view === 'nginx') loadNginx();
    if (inventories[view]) loadInventory(view);
};
const terminals = new Set();
const terminalFontKey = 'controlnow-terminal-font-size';
const minTerminalFont = 9;
const maxTerminalFont = 22;
const readTerminalFont = () => {
    try {
        const size = Number(localStorage.getItem(terminalFontKey));
        if (Number.isInteger(size) && size >= minTerminalFont && size <= maxTerminalFont) return size;
    } catch {
        // Storage may be unavailable in private browsing.
    }
    return 13;
};
let terminalFont = readTerminalFont();
const makeTerminal = () => {
    const instance = new Terminal({
        cursorBlink: true,
        cursorStyle: 'bar',
        fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, "Roboto Mono", "Droid Sans Mono", monospace',
        fontSize: terminalFont,
        scrollback: 10000,
        theme: terminalTheme(),
    });
    terminals.add(instance);
    return instance;
};
document.addEventListener('themechange', () =>
    terminals.forEach((instance) => {
        instance.options.theme = terminalTheme();
    }),
);
const activeTerminalSocket = () => state.socket?.activeTab ?? state.socket;
const activeTerminal = () => activeTerminalSocket()?.terminal;
const terminalTabs = () => state.socket ? [state.socket, ...state.socket.tabs] : [];
const renderTerminalTabs = () => {
    const active = activeTerminalSocket();
    $('[data-terminal-tabs]').replaceChildren(...terminalTabs().map((socket, index) =>
        el('div', { class: 'terminal-tab' },
            el('button', {
                type: 'button', 'data-terminal-tab': index, 'aria-pressed': String(active === socket),
                title: socket.title, text: socket.title,
            }),
            ...(index ? [ib('x', `Close ${socket.title}`, { 'data-terminal-close': index })] : []),
        ),
    ));
    $('[data-panel-restart-shell]').hidden = !active?.restartShell || active.starting || active.shellReady;
};
const activateTerminal = (socket, focus = true) => {
    if (!socket || !state.socket) return;
    state.socket.activeTab = socket;
    terminalTabs().forEach((tab) => { tab.element.hidden = tab !== socket; });
    resetTerminalModifiers();
    renderTerminalTabs();
    if (state.view === 'terminal') {
        fitTerminal();
        if (panelMode && socket === state.socket) socket.restartShell?.();
        if (focus) socket.terminal.focus();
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
    socket.tabs?.forEach(disposeShell);
    clearTimeout(socket.idleTimer);
    clearTimeout(socket.reconnect?.timer);
    clearInterval(socket.inventoryTimer);
    if (state.parkedShells.get(socket.profile.id) === socket) state.parkedShells.delete(socket.profile.id);
    socket.close?.().catch(() => {});
    socket.unbindSelection?.();
    terminals.delete(socket.terminal);
    socket.terminal.dispose();
    socket.element.remove();
};
const clearHost = (message = '', retainShell = false) => {
    resetTerminalModifiers();
    $('[data-terminal-new]').open = false;
    $('[data-terminal-paste]').close();
    const socket = state.socket;
    if (socket && retainShell && socket.ready && socket.expiresAt > Date.now()) {
        clearInterval(socket.inventoryTimer);
        terminalTabs().forEach((tab) => { tab.element.hidden = true; });
        state.parkedShells.set(socket.profile.id, socket);
    } else if (socket) disposeShell(socket);
    state.socket = null;
    $('[data-host-trust]').close();
    state.connectionMessage = message;
    renderTerminalTabs();
    resetFiles();
    state.resources.clear();
    state.vmDetail = null;
    state.pendingView = null;
    resetNginx();
    Object.values(views).forEach((view) => view.reset?.());
    state.ci = false;
    Object.keys(inventories).forEach((view) => {
        const screen = $(`[data-screen="${view}"]`);
        $('[data-resource-list]', screen).replaceChildren();
        $('[data-resource-message]', screen).textContent = '';
    });
    $$('[data-firewall-summary], [data-firewall-listening]').forEach((node) => node.replaceChildren());
    $('[data-panel-restart-shell]').hidden = true;
    showView(panelMode ? 'prefs' : 'servers');
    render();
};
/* Start a shell again after its connection dropped. Returns whether another attempt is scheduled. */
const reconnectShell = (socket, start, lost) => {
    const retrying = Boolean(socket.reconnect);
    socket.reconnect = null;
    if (!lost && !retrying) return false;
    const { terminal } = socket;
    if (lost) {
        socket.lost = true;
        // The dropped program could not restore the terminal modes it had set.
        // Saving the cursor first keeps its place when the normal screen is already active.
        terminal.write(`\x1b7\x1b[?1049l\x1b[?1;1000;1002;1003;1006;2004l\x1b[!p`);
    }
    if (!canReconnect(socket.error)) return false;
    socket.attempts = nextAttempt(socket.attempts, lost ? Date.now() - socket.readyAt : 0);
    const seconds = reconnectDelay(socket.attempts);
    terminal.writeln(`\r\nConnection lost. Reconnecting in ${seconds} s (attempt ${socket.attempts})…`);
    socket.reconnect = { start, timer: setTimeout(start, seconds * 1000) };
    return true;
};
const shellReady = (socket) => {
    clearTimeout(socket.reconnect?.timer);
    Object.assign(socket, { ready: true, shellReady: true, starting: false, lost: false, reconnect: null, readyAt: Date.now() });
};
const reconnectNow = () => [state.socket, ...state.parkedShells.values()]
    .flatMap((socket) => socket ? [socket, ...socket.tabs] : [])
    .forEach((socket) => socket.reconnect?.start());
window.addEventListener('online', reconnectNow);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) reconnectNow();
});
const sendTerminalInput = (socket, input) => {
    if (!socket?.ready || socket.disposed) return;
    if (socket.restartShell && !socket.shellReady) return;
    const transport = socket.send;
    socket.pendingInput = (socket.pendingInput ?? Promise.resolve())
        .then(() => {
            if (socket.ready && !socket.disposed && socket.send === transport) return transport(input);
        })
        .catch((error) => toast(String(error)));
};
const terminalInput = (input) => sendTerminalInput(activeTerminalSocket(), input);
const clearMobileTerminalInput = (instance) => {
    if (!/Android|iPhone|iPad|iPod/.test(navigator.userAgent) &&
        !(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return;
    const textarea = instance.textarea;
    let composing = false;
    let cleanupTimer;
    const clearAfterInput = () => {
        clearTimeout(cleanupTimer);
        if (composing) return;
        // xterm reads the textarea in a timer when the IME commits or sends key code 229.
        // Clear it after that read so the next key cannot replay previously sent text.
        cleanupTimer = setTimeout(() => {
            if (!instance.options.screenReaderMode) textarea.value = '';
        }, 0);
    };
    textarea.addEventListener('compositionstart', () => {
        composing = true;
        clearTimeout(cleanupTimer);
    });
    textarea.addEventListener('compositionend', () => {
        composing = false;
        clearAfterInput();
    });
    textarea.addEventListener('keydown', clearAfterInput, { capture: true });
    textarea.addEventListener('keyup', clearAfterInput, { capture: true });
    textarea.addEventListener('input', clearAfterInput, { capture: true });
};
const bindTerminal = (instance, getSocket) => {
    instance.attachCustomKeyEventHandler((event) => {
        const key = event.key.toLowerCase();
        // Leave clipboard shortcuts to the browser so xterm receives native copy and paste events.
        // Ctrl+C copies only a selection; otherwise it must reach the shell as an interrupt.
        if (!event.ctrlKey || event.altKey || event.metaKey) return true;
        return !(key === 'v' || (key === 'c' && instance.hasSelection()));
    });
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
        let offset = 0;
        while (offset < input.length) {
            let end = Math.min(input.length, offset + 65536);
            // A JavaScript chunk can end between the code units of a supplementary character.
            const nextUnit = input.charCodeAt(end);
            if (nextUnit >= 0xdc00 && nextUnit <= 0xdfff) end--;
            sendTerminalInput(socket, { kind: 'text', input: input.slice(offset, end) });
            offset = end;
        }
    });
    instance.onBinary((input) => sendTerminalInput(getSocket(), {
        kind: 'binary', input: Array.from(input, (byte) => byte.charCodeAt(0)),
    }));
    instance.onResize(({ cols, rows }) => sendTerminalInput(getSocket(), { kind: 'resize', cols, rows }));
};
const createShell = (profile, title) => {
    const terminal = makeTerminal();
    const fit = new FitAddon();
    const element = document.createElement('div');
    element.className = 'terminal-surface';
    element.addEventListener('paste', () => {
        if (terminal === activeTerminal()) resetTerminalModifiers();
    }, { capture: true });
    $('[data-terminal]').append(element);
    terminal.loadAddon(fit);
    const socket = { profile, title, terminal, fit, element };
    bindTerminal(terminal, () => socket);
    return socket;
};
const renderTerminalFont = () => {
    $('[data-terminal-tool="smaller"]').disabled = terminalFont === minTerminalFont;
    $('[data-terminal-tool="larger"]').disabled = terminalFont === maxTerminalFont;
    $('[data-terminal-font-size]').value = `Terminal font size ${terminalFont} pixels`;
};
const applyTerminalFont = (size) => {
    terminalFont = Math.min(maxTerminalFont, Math.max(minTerminalFont, size));
    try {
        localStorage.setItem(terminalFontKey, String(terminalFont));
    } catch {
        // The size still applies for this session.
    }
    renderTerminalFont();
    fitTerminal();
};
const copyTerminalSelection = async (instance) => {
    const text = instance.getSelection();
    if (!text) return toast('Select text in the terminal first.');
    await writeClipboardText(text).then(() => toast('Copied.'), () => toast('Clipboard access was denied.'));
    instance.clearSelection();
};
const terminalTool = async (tool) => {
    const socket = activeTerminalSocket();
    const instance = activeTerminal();
    if (!instance) return;
    if (tool === 'snippets') {
        openTerminalSnippets((command) => {
            if (activeTerminalSocket() !== socket || !socket.ready || (socket.restartShell && !socket.shellReady)) {
                toast('Open a shell before inserting a snippet.');
                return false;
            }
            resetTerminalModifiers();
            instance.paste(command);
            queueMicrotask(() => instance.focus());
            return true;
        });
        return;
    }
    if (tool === 'copy') return copyTerminalSelection(instance);
    if (tool === 'paste') {
        const dialog = $('[data-terminal-paste]');
        let text = await readClipboardText().catch(() => null);
        if (activeTerminalSocket() !== socket || state.view !== 'terminal' || dialog.open) return;
        if (text == null) {
            const input = $('textarea', dialog);
            dialog.returnValue = '';
            dialog.showModal();
            text = await new Promise((resolve) => dialog.addEventListener('close', () => {
                resolve(dialog.returnValue === 'paste' ? input.value : '');
                input.value = '';
            }, { once: true }));
        }
        if (activeTerminalSocket() !== socket || state.view !== 'terminal') return;
        if (text) {
            resetTerminalModifiers();
            instance.paste(text);
        }
    }
    if (tool === 'smaller' || tool === 'larger') {
        applyTerminalFont(terminalFont + (tool === 'larger' ? 1 : -1));
        return;
    }
    if (tool === 'clear') instance.clear();
    instance.focus();
};
const fitTerminal = () => {
    if (state.view !== 'terminal') return;
    if (window.visualViewport && window.matchMedia('(max-width: 760px)').matches)
        $('.app').style.setProperty('--app-height', `${window.visualViewport.height}px`);
    const socket = activeTerminalSocket();
    if (!socket) return;
    // xterm caches DOM glyph widths when it opens. Measure only after revealing the shell.
    if (socket.terminal.options.fontSize !== terminalFont) socket.terminal.options.fontSize = terminalFont;
    if (!socket.terminal.element) {
        socket.terminal.open(socket.element);
        socket.unbindSelection = bindTouchSelection(socket.terminal, socket.element, () => copyTerminalSelection(socket.terminal));
        clearMobileTerminalInput(socket.terminal);
    }
    socket.fit.fit();
};
window.addEventListener('resize', fitTerminal);
window.visualViewport?.addEventListener('resize', fitTerminal);

const openTerminalTab = async (title, target, command) => {
    if (!connected()) return;
    const host = state.socket;
    const socket = createShell(host.profile, title);
    socket.tmuxId = target?.tmuxId;
    host.tabs.push(socket);
    activateTerminal(socket);
    showView('terminal');
    fitTerminal();
    socket.terminal.focus();
    const receive = (event) => {
        if (socket.disposed) return;
        if (event.kind === 'ready') {
            const firstConnection = !socket.readyAt;
            shellReady(socket);
            sendTerminalInput(socket, { kind: 'resize', cols: socket.terminal.cols, rows: socket.terminal.rows });
            if (command && firstConnection) sendTerminalInput(socket, { kind: 'text', input: `${command}\r` });
        } else if (event.kind === 'output') {
            socket.terminal.write(Uint8Array.from(atob(event.data), (byte) => byte.charCodeAt(0)));
        } else if (event.kind === 'error') {
            socket.error = event.message;
            socket.terminal.writeln(`\r\n${event.message}`);
        } else if (event.kind === 'closed') {
            Object.assign(socket, { ready: false, shellReady: false, starting: false });
            if (reconnectShell(socket, start, event.lost)) return;
            socket.tmuxId = null;
            socket.terminal.writeln('\r\nShell closed.');
        }
    };
    const start = async () => {
        if (socket.disposed || socket.starting || socket.shellReady) return;
        clearTimeout(socket.reconnect?.timer);
        socket.starting = true;
        socket.error = null;
        try {
            Object.assign(socket, nativeTerminal(host.profile, socket.terminal.cols, socket.terminal.rows, receive, target));
            await socket.start();
            if (socket.disposed) await socket.close();
        } catch (error) {
            receive({ kind: 'error', message: error.message ?? String(error) });
            receive({ kind: 'closed' });
        }
    };
    await start();
};
const tmuxSessionIsOpen = (host, session) =>
    [host, ...state.parkedShells.values()].some((socket) => {
        const profile = socket.profile;
        if (profile.host !== host.profile.host || profile.port !== host.profile.port ||
            profile.username !== host.profile.username) return false;
        return (!panelMode && socket.shellReady && profile.persistent &&
            session.name === `controlnow-${profile.id.toLowerCase()}`) ||
            socket.tabs.some((tab) => tab.tmuxId === session.id);
    });
const openTmuxSession = (host, session) => {
    if (state.socket !== host || tmuxSessionIsOpen(host, session)) return;
    openTerminalTab(`tmux · ${session.name}`, { tmuxId: session.id });
};
const newTmuxSession = async (host) => {
    try {
        const { items: [session] } = await operate(host.profile, { action: 'tmux.create' }, { label: 'Create tmux session' });
        if (!session) throw new Error('tmux did not return the new session ID.');
        openTmuxSession(host, session);
    } catch (error) {
        if (state.socket === host) toast(error.message ?? String(error));
    }
};
const pickTmuxSession = async (host) => {
    const status = el('p', { role: 'status', text: 'Loading tmux sessions…' });
    const list = el('div', { class: 'menu', hidden: true });
    const body = el('div', { class: 'terminal-tmux-sessions' }, status, list);
    const sheet = ui.openSheet({ title: 'Attach to tmux', icon: 'square-terminal', body, size: 'sm' });
    try {
        const { items } = await operate(host.profile, { action: 'tmux.list' }, { background: true });
        if (!sheet.element.open) return;
        if (state.socket !== host) return sheet.close();
        const available = items.filter((session) => !tmuxSessionIsOpen(host, session));
        status.textContent = available.length ? '' : 'No tmux sessions available to attach.';
        list.hidden = !available.length;
        list.replaceChildren(...available.map((session) => {
            const button = el('button', { type: 'button', text: session.name });
            button.addEventListener('click', () => {
                sheet.close();
                openTmuxSession(host, session);
            });
            return button;
        }));
    } catch (error) {
        if (sheet.element.open) status.textContent = error.message ?? String(error);
    }
};
const closeTerminalTab = (socket) => {
    const host = state.socket;
    if (!socket || socket === host) return;
    const index = host.tabs.indexOf(socket);
    host.tabs.splice(index, 1);
    disposeShell(socket);
    if (activeTerminalSocket() === socket) activateTerminal(host.tabs[index] ?? host.tabs[index - 1] ?? host);
    else renderTerminalTabs();
};
const openVmConsole = (name) => {
    if (!connected() || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name)) {
        toast('Invalid virtual machine name.');
        return;
    }
    openTerminalTab(`VM · ${name}`, { vmName: name });
};

const needNative = () =>
    toast('Install ControlNow to connect directly over SSH.');
const confirmHostKey = (host, port, fingerprint, previous) => {
    const dialog = $('[data-host-trust]');
    $('#host-trust-title', dialog).textContent = previous ? 'SSH host key changed' : 'Trust this SSH host key?';
    $('[data-trust-host]', dialog).textContent = `${host} (port ${port})`;
    $('[data-trust-previous]', dialog).hidden = !previous;
    $('[data-trust-saved-fingerprint]', dialog).textContent = previous;
    $('[data-trust-warning]', dialog).hidden = !previous;
    $('[data-trust-fingerprint]', dialog).textContent = fingerprint;
    $('[value="trust"]', dialog).textContent = previous ? 'Replace key and connect' : 'Trust and connect';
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
    if (!native && !panelMode) return needNative();
    let profile = selectedProfile();
    if (!profile) return toast('Select a server first.');
    if (profile.missingKey) return toast('The saved SSH key is unavailable. Choose an available key in server settings.');
    if (state.socket) return;
    const showWorkspace = (socket) => {
        renderTerminalTabs();
        state.connectionMessage = `Connected to ${profile.name}.`;
        render();
        const view = state.pendingView ?? 'host';
        state.pendingView = null;
        if (view === 'docker') views.docker?.setProject?.(null);
        showView(view);
        refreshInventories();
        socket.inventoryTimer = setInterval(refreshInventories, 60000);
    };
    const parked = state.parkedShells.get(profile.id);
    if (parked && parked.expiresAt > Date.now()) {
        state.parkedShells.delete(profile.id);
        state.socket = parked;
        activateTerminal(parked.activeTab ?? parked, false);
        showWorkspace(parked);
        return;
    }
    if (parked) disposeShell(parked);
    const socket = createShell(profile, `Host · ${profile.name}`);
    socket.tabs = [];
    const receive = (event) => {
        if (socket.disposed) return;
        if (event.kind === 'ready') {
            const firstConnection = !socket.ready;
            const restored = socket.lost;
            shellReady(socket);
            if (firstConnection) showWorkspace(socket);
            else if (restored && state.socket === socket) {
                state.connectionMessage = `Reconnected to ${profile.name}.`;
                toast(state.connectionMessage);
                render();
                refreshInventories();
            }
            if (state.socket === socket) renderTerminalTabs();
            fitTerminal();
            sendTerminalInput(socket, { kind: 'resize', cols: socket.terminal.cols, rows: socket.terminal.rows });
            socket.onShellReady?.();
            socket.onShellReady = null;
        } else if (event.kind === 'output') {
            socket.terminal.write(Uint8Array.from(atob(event.data), (byte) => byte.charCodeAt(0)));
        } else if (event.kind === 'error') {
            socket.error = event.message;
            socket.terminal.writeln('\r\n' + event.message);
        } else if (event.kind === 'closed') {
            if (socket.ready) {
                socket.shellReady = false;
                socket.starting = false;
                socket.onShellReady = null;
                const retrying = reconnectShell(socket, restartShell, event.lost);
                if (!retrying) socket.terminal.writeln('\r\nShell closed.');
                if (state.socket !== socket) return;
                if (event.lost) {
                    state.connectionMessage = `Connection to ${profile.name} lost.${retrying ? ' Reconnecting…' : ''}`;
                    toast(state.connectionMessage);
                } else if (socket.lost && !retrying) {
                    state.connectionMessage = socket.error || `Could not reconnect to ${profile.name}.`;
                    toast(state.connectionMessage);
                }
                render();
                renderTerminalTabs();
            } else if (state.socket === socket) {
                clearHost(socket.error || `Connection to ${profile.name} closed.`);
            } else {
                disposeShell(socket);
                render();
            }
        }
    };
    state.socket = socket;
    activateTerminal(socket, false);
    const restartShell = async () => {
        if (socket.disposed || socket.starting || socket.shellReady) return;
        clearTimeout(socket.reconnect?.timer);
        socket.starting = true;
        socket.error = null;
        renderTerminalTabs();
        try {
            Object.assign(socket, nativeTerminal(profile, socket.terminal.cols, socket.terminal.rows, receive));
            await socket.start();
            if (socket.disposed) await socket.close();
        } catch (error) {
            receive({ kind: 'error', message: error.message ?? String(error) });
            receive({ kind: 'closed' });
        }
    };
    if (panelMode) {
        socket.restartShell = restartShell;
        socket.ready = true;
        showWorkspace(socket);
        return;
    }
    state.connectionMessage = `Connecting to ${profile.name}…`;
    render();
    try {
        const { id, host, port, fingerprint: previous } = profile;
        const fingerprint = await hostFingerprint(host, port);
        if (state.socket !== socket) return;
        if (fingerprint !== previous) {
            const trusted = await confirmHostKey(host, port, fingerprint, previous);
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
                    (current.fingerprint !== previous && current.fingerprint !== fingerprint)
                ) {
                    throw new Error('The server profile changed. Reconnect to verify its host key.');
                }
                return { ...current, fingerprint };
            });
            if (state.socket !== socket) return;
            profile = selectedProfile();
            socket.profile = profile;
        }
        socket.restartShell = restartShell;
        await restartShell();
    } catch (error) {
        if (state.socket === socket) {
            clearHost(error.message ?? String(error));
        }
    }
};
const resourceActions = new WeakMap();
const actionIcons = {
    'compose.status': 'list',
    'compose.start': 'circle-play',
    'compose.stop': 'circle-stop',
    'compose.restart': 'rotate-cw',
    'compose.renew': 'refresh-cw',
    'compose.build': 'wrench',
    'compose.logs': 'scroll-text',
    'vm.start': 'play',
    'vm.stop': 'power',
    'vm.restart': 'rotate-cw',
    'firewall.rule': 'pencil',
    'firewall.delete': 'trash-2',
};
const actionLabels = { 'compose.start': 'Up' };
const toneClass = { positive: 'ok', warning: 'warn' };
const composeCard = (item, actions) => {
    const tone = item.total && item.running === item.total ? 'ok' : item.running ? 'warn' : item.tone === 'warning' ? 'bad' : '';
    const isRunning = ({ state }) => state.toLowerCase() === 'running';
    const states = [...item.containers].sort((a, b) => isRunning(b) - isRunning(a)).map((container) => {
        const node = dot(isRunning(container) ? 'ok' : tone === 'bad' ? 'bad' : '');
        node.title = container.service;
        return node;
    });
    const badge = pill(tone, item.total ? `${item.running}/${item.total}` : 'Not started');
    badge.title = item.status;
    return el('article', { class: 'card stack compose-card' },
        el('div', { class: 'h' },
            el('span', { class: 'si' }, icon('layers')),
            el('div', { class: 'grow' }, el('b', { text: item.name }), el('span', { class: 't2', text: item.detail })),
            badge),
        el('div', { class: 'svcdots' }, ...(states.length ? states : [el('span', { class: 'dim', text: 'No containers' })])),
        el('div', { class: 'acts' },
            el('div', { class: 'ra' }, ...actions),
            el('div', { class: 'ra' },
                ...(item.configPath ? [btn('pencil', 'Edit file', { 'data-compose-edit': item.configPath, 'data-compose-override': item.overridePath ?? '', 'data-compose-env': item.envPath ?? '' }, 'ghost')] : []),
                btn('container', 'Containers', { 'data-compose-containers': item.project }, 'ghost'))));
};
const vmCard = (item, actions) => {
    const running = item.status === 'running';
    const stateIcon = running ? 'circle-play' : /paused/.test(item.status) ? 'circle-pause' : 'power';
    return el('article', { class: 'card vm' },
        el('div', { class: 'h' },
            el('span', { class: 'os' }, icon('monitor')),
            el('div', { class: 'grow' }, el('b', { text: item.name })),
            pill(toneClass[item.tone] ?? '', item.status, stateIcon)),
        el('div', { class: 'acts' },
            el('div', { class: 'ra' }, ...actions),
            el('div', { class: 'ra' },
                ib('info', 'Details', { 'data-vm-details': item.name }),
                ib('settings-2', 'Edit hardware', { 'data-vm-edit': item.name }),
                ib('monitor-play', 'Console', { 'data-vm-console': item.name, disabled: !running }))));
};
const ruleBadge = (status) => {
    const verb = status.split(/\s+/)[0].toUpperCase();
    return el('span', { class: `act ${verb === 'REJECT' ? 'DENY' : verb}`, text: status });
};
const ruleCols = [
    { label: '#', w: '44px' },
    { label: 'Action', w: '120px' },
    { label: 'To', w: 'minmax(110px, 1fr)', icon: 'arrow-right', m: 1 },
    { label: 'From', w: 'minmax(120px, 1.4fr)' },
    { label: '', w: '72px', m: 1 },
];
const listeningCols = [
    { label: 'Address', w: 'minmax(140px, 1fr)', icon: 'plug', m: 1 },
    { label: 'Process', w: 'minmax(100px, 1fr)' },
];
const listeningAddress = ({ address, port }) => (address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`);
const summaryCard = (iconName, tone, value, label) =>
    el('section', { class: 'card sumc' }, el('span', { class: `ic ${tone}`.trim() }, icon(iconName)), el('div', null, el('b', { text: value }), el('small', { text: label })));
const renderFirewall = (inventory, items, list, buttonsFor) => {
    const status = inventory.summary?.replace(/^UFW:\s*/, '') ?? '';
    const active = /^active/i.test(status);
    $('[data-firewall-summary]').replaceChildren(
        summaryCard(active ? 'shield-check' : 'shield-off', active ? 'ok' : 'warn', status ? status[0].toUpperCase() + status.slice(1) : '—', 'UFW status'),
        summaryCard('list-ordered', '', String(inventory.items ? items.length : '—'), 'firewall rules'),
        summaryCard('radio', '', String(inventory.listening ? inventory.listening.length : '—'), 'listening entries'),
    );
    if (!items.length) list.replaceChildren(empty('shield', inventory.items ? 'No rules' : 'No data'));
    else {
        const { root, tl } = makeTable(ruleCols);
        items.forEach((item) => tl.append(tr([
            el('span', { class: 'mono dim', text: item.id }),
            ruleBadge(item.status),
            el('div', null, el('div', { class: 't1 mono', text: item.name }), el('div', { class: 'msub' }, ruleBadge(item.status), el('span', { text: item.detail }))),
            el('span', { class: 'mono', text: item.detail || '—' }),
            el('div', { class: 'ra' }, ...buttonsFor(item)),
        ], ruleCols)));
        list.replaceChildren(root);
    }
    const sockets = inventory.listening;
    const target = $('[data-firewall-listening]');
    if (!sockets) {
        target.replaceChildren(empty('radio', inventory.items ? 'Could not read listening ports.' : 'Loading…'));
        return;
    }
    if (!sockets.length) {
        target.replaceChildren(empty('radio', 'Nothing is listening.'));
        return;
    }
    const { root, tl } = makeTable(listeningCols);
    [...sockets].sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol)).forEach((socket) => {
        const pids = socket.pids.length ? `PID${socket.pids.length === 1 ? '' : 's'} ${socket.pids.join(', ')}` : '';
        const owner = [socket.process, pids].filter(Boolean).join(' · ') || '—';
        tl.append(tr([
            el('div', null,
                el('div', { class: 't1 mono', text: listeningAddress(socket) }, el('span', { class: 'chip', text: socket.protocol })),
                el('div', { class: 'msub' }, el('span', { text: owner }))),
            el('div', null, el('div', { class: 't1', text: socket.process ?? '—' }), el('div', { class: 't2', text: pids })),
        ], listeningCols));
    });
    target.replaceChildren(root);
};
const renderers = { compose: composeCard, vms: vmCard };
const renderInventory = (view) => {
    const inventory = state.resources.get(view);
    if (!inventory) return;
    const screen = $(`[data-screen="${view}"]`);
    const list = $('[data-resource-list]', screen);
    const items = inventory.items ?? [];
    const message = [
        inventory.error,
        !inventory.items && !inventory.error && 'Loading…',
        inventory.items && !inventory.items.length && 'No items found.',
    ]
        .filter(Boolean)
        .join(' ');
    const status = $('[data-resource-message]', screen);
    if (status.textContent !== message) status.textContent = message;
    const count = $('[data-resource-count]', screen);
    if (count) count.textContent = items.length;
    const signature = JSON.stringify([
        items,
        inventory.busy,
        inventory.error,
        inventory.updated,
        inventory.listening,
    ]);
    if (inventory.signature === signature) return;
    inventory.signature = signature;
    const focusedAction = resourceActions.get(document.activeElement);
    let nextFocus;
    const buttonsFor = (item) =>
        item.actions.map((operation) => {
            const label = actionLabels[operation.action] ?? operation.label;
            const button = ib(actionIcons[operation.action] ?? 'zap', label, { 'aria-label': `${label} ${item.name}` }, operation.action === 'firewall.delete' ? 'sm dng' : view === 'firewall' ? 'sm' : '');
            button.disabled = Boolean(inventory.busy || inventory.error);
            resourceActions.set(button, { view, item, operation });
            if (focusedAction?.item.id === item.id && focusedAction.operation.action === operation.action) nextFocus = button;
            return button;
        });
    if (view === 'firewall') renderFirewall(inventory, items, list, buttonsFor);
    else list.replaceChildren(...items.map((item) => renderers[view](item, buttonsFor(item))));
    nextFocus?.focus({ preventScroll: true });
};
const loadInventory = async (view, background = false) => {
    if (!connected() || !inventories[view]) return;
    const socket = state.socket;
    let inventory = state.resources.get(view);
    if (!inventory) {
        inventory = {};
        state.resources.set(view, inventory);
    }
    if (inventory.busy || inventory.pending) return;
    const profile = selectedProfile();
    const request = Promise.all([
        operate(profile, { action: inventories[view] }, { background }),
        view === 'firewall'
            ? operate(profile, { action: 'firewall.listening' }, { background: true }).then((result) => result.items, () => null)
            : null,
    ]);
    inventory.pending = request;
    renderInventory(view);
    try {
        const [result, listening] = await request;
        if (state.socket !== socket || inventory.busy) return;
        inventory.items = result.items;
        inventory.summary = result.summary;
        inventory.listening = listening;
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
    Object.keys(inventories).forEach((view) => loadInventory(view, true));
    views.dnconfig?.detect();
    views.ci?.detect().then((found) => {
        if (found === state.ci) return;
        state.ci = found;
        renderConnection();
    });
};
const showOutput = (title, text, { subtitle, kind = 'full', size = '' } = {}) =>
    ui.openSheet({
        title,
        subtitle,
        icon: 'scroll-text',
        kind,
        size,
        body: el('pre', { class: 'lines', text: text?.trim() || 'No output.' }),
    });
const runResourceAction = async (view, operation, item) => {
    if (!connected()) return false;
    const socket = state.socket;
    const profile = selectedProfile();
    const inventory = state.resources.get(view);
    if (!inventory || inventory.busy || (item && inventory.error)) return false;
    if (
        operation.confirm &&
        !(await ui.confirmAction({
            title: `${operation.label}?`,
            message: operation.confirm,
            confirmLabel: operation.label,
        }))
    )
        return false;
    if (state.socket !== socket || inventory.busy) return false;
    inventory.busy = true;
    renderInventory(view);
    try {
        const data = await operate(profile, {
            action: operation.action,
            ...operation.args,
        });
        if (state.socket !== socket) return false;
        if (item && operation.action === 'compose.logs') {
            const box = el('div', { class: 'docker-log-terminal full', 'aria-label': 'Compose logs' });
            const copy = btn('copy', 'Copy', {}, 'ghost');
            const sheet = ui.openSheet({
                title: `Logs · ${item.name}`,
                icon: 'scroll-text',
                body: el('div', { class: 'v-view' }, el('div', { class: 'toolbar' }, copy), box),
                kind: 'full',
            });
            const logs = mountLogTerminal(box);
            logs.update(data.output);
            copy.addEventListener('click', () => writeClipboardText(logs.text()).then(() => toast('Copied.'), () => toast('Clipboard access was denied.')));
            sheet.element.addEventListener('close', () => logs.dispose(), { once: true });
        } else if (item && /\.status$/.test(operation.action)) {
            showOutput(item.name, data.output, { subtitle: operation.label });
        } else {
            toast(`${operation.label} completed.`);
        }
        return true;
    } catch (error) {
        if (state.socket === socket) toast(error.message ?? String(error));
        return false;
    } finally {
        await inventory.pending?.catch(() => {});
        inventory.busy = false;
        if (state.socket === socket) {
            renderInventory(view);
            loadInventory(view);
        }
    }
};
const vmForceAction = async (name, action, label, reload) => {
    if (
        !connected() ||
        !(await ui.confirmAction({
            title: `${label} ${name}?`,
            message: 'This may cause data loss.',
            confirmLabel: label,
        }))
    )
        return;
    const socket = state.socket;
    try {
        await operate(selectedProfile(), { action, name });
        if (state.socket === socket && state.vmDetail === name) {
            toast(`${label} completed.`);
            reload();
            loadInventory('vms');
        }
    } catch (error) {
        if (state.socket === socket) toast(error.message ?? String(error));
    }
};
const editVmHardware = (name) => {
    if (!connected()) return;
    const socket = state.socket;
    const profile = selectedProfile();
    openVmHardware(name, {
        ui,
        operate: (body) => operate(profile, body),
        alive: () => state.socket === socket,
        changed: () => loadInventory('vms'),
    });
};
const showVmDetails = (name) => {
    if (!connected()) return;
    state.vmDetail = name;
    const socket = state.socket;
    const output = el('pre', { class: 'lines', text: 'Loading VM details…' });
    const load = async () => {
        output.textContent = 'Loading VM details…';
        try {
            const result = await operate(selectedProfile(), { action: 'vm.details', name });
            if (state.socket === socket && state.vmDetail === name)
                output.textContent = result.output || 'No VM details available.';
        } catch (error) {
            if (state.socket === socket && state.vmDetail === name)
                output.textContent = `Could not load VM details: ${error.message ?? String(error)}`;
        }
    };
    const keepOpen = (task) => async () => {
        await task();
        return false;
    };
    const sheet = ui.openSheet({
        title: name,
        subtitle: 'Hardware, network and statistics',
        icon: 'monitor',
        kind: 'full',
        body: output,
        actions: [
            { label: 'Refresh', icon: 'refresh-cw', onClick: keepOpen(load) },
            { label: 'Console', icon: 'monitor-play', onClick: () => { openVmConsole(name); } },
            { label: 'Edit hardware', icon: 'settings-2', onClick: () => { editVmHardware(name); } },
            { label: 'Force reset', danger: true, onClick: keepOpen(() => vmForceAction(name, 'vm.reset', 'Force reset', load)) },
            { label: 'Force shutdown', danger: true, onClick: keepOpen(() => vmForceAction(name, 'vm.destroy', 'Force shutdown', load)) },
        ],
    });
    sheet.element.addEventListener('close', () => {
        if (state.vmDetail === name) state.vmDetail = null;
    });
    load();
};
const browseDirectory = async (path, { fresh = false } = {}) => {
    if (!connected()) return;
    const socket = state.socket;
    if (fresh) fileExplorer.invalidate();
    const request = fileExplorer.load(path);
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
        fileExplorer.updateUsage();
    }
};
const fileExplorer = mountFileExplorer($('[data-file-explorer]'), {
    panel: panelMode,
    request: (body, options) => operate(selectedProfile(), body, options),
    currentDirectory: () => connected() && state.directoryLoaded && !state.directoryRequest ? state.directory : null,
    refreshManager: () => {
        if (state.directoryLoaded && !state.directoryRequest) browseDirectory(state.directory);
    },
    renderManager: renderFileEntries,
    openFile: (path, button, action = 'files.preview') => editFile(action, path, button),
    canAddToConfig: () => views.dnconfig?.canAdd(),
    addToConfig: (path) => views.dnconfig.addPaths([path]),
    permissionsForm: ({ path, name, mode, run }) => {
        const body = el('div', { class: 'form-col' }, field('Permissions (octal)', {
            value: mode,
            required: true,
            inputmode: 'numeric',
            maxlength: 4,
        }));
        const input = body.querySelector('input');
        openForm({
            title: `Change permissions for ${name}`,
            subtitle: path,
            icon: 'lock',
            body,
            label: 'Apply',
            onSubmit: () => run(input.value.trim()),
        });
        input.select();
    },
    destinationForm: ({ label, icon, path, name, directory, run, destination = path }) => {
        const rename = label === 'Rename';
        const body = el('div', { class: 'form-col' }, field(rename ? 'New name' : 'Destination path', {
            value: rename ? name : destination,
            required: true,
        }));
        const sheet = openForm({
            title: `${label} ${name}`,
            subtitle: path,
            icon,
            body,
            label,
            onSubmit: () => {
                const value = body.querySelector('input').value;
                if (rename && (!value || value === '.' || value === '..' || /[/\r\n]/.test(value)))
                    throw new Error('Enter a name without slashes or line breaks.');
                return run(rename ? fileChild(directory, value) : value);
            },
        });
        if (rename) sheet.element.querySelector('input').select();
    },
    onClose: () => pageSetups.files(),
});
const fileChild = (directory, name) => `${directory.replace(/\/$/, '')}/${name}`;
const uploadFiles = async (files, button) => {
    if (!connected() || !state.directoryLoaded || state.directoryRequest || !files.length) return;
    const { socket, directory } = state;
    const profile = selectedProfile();
    let uploaded = 0;
    button.disabled = true;
    try {
        for (const file of files) {
            if (state.socket !== socket) break;
            try {
                await operate(profile, { action: 'files.upload', path: fileChild(directory, file.name), file }, { label: `Upload ${file.name}` });
                uploaded++;
            } catch (error) {
                toast(`${file.name}: ${error?.message ?? String(error)}`);
            }
        }
        if (uploaded === files.length) toast(`${uploaded} ${uploaded === 1 ? 'file' : 'files'} uploaded.`);
    } finally {
        button.disabled = false;
        if (uploaded && state.socket === socket) {
            fileExplorer.invalidate();
            if (state.directory === directory && !state.directoryRequest) browseDirectory(directory);
        }
    }
};
const transferDownload = async (path) => {
    const name = path.split('/').pop();
    const result = await operate(selectedProfile(), { action: 'files.download', path }, { label: `Download ${name}` });
    if (typeof result !== 'string') {
        const url = URL.createObjectURL(result);
        const link = el('a', { href: url, download: name, hidden: true });
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
    return result;
};
const downloadFile = async (path, button) => {
    if (!connected() || !path) return;
    button.disabled = true;
    try {
        const result = await transferDownload(path);
        if (typeof result === 'string') toast(`Downloaded to ${result}`);
    } catch (error) {
        toast(error?.message ?? String(error));
    } finally {
        button.disabled = false;
    }
};
const nginxCols = {
    sites: [
        { label: 'Site', w: 'minmax(180px, 1.2fr)', icon: 'globe', m: 1 },
        { label: 'Location', w: 'minmax(180px, 1.4fr)' },
        { label: 'State', w: '110px' },
        { label: '', w: '120px', m: 1 },
    ],
    templates: [
        { label: 'Template', w: 'minmax(180px, 1.2fr)', icon: 'file-code', m: 1 },
        { label: 'Location', w: 'minmax(180px, 1.4fr)' },
    ],
};
const nginxLogRoot = $('[data-nginx-logs]');
const nginxLogs = mountNginxLogs(nginxLogRoot, (body) => operate(selectedProfile(), body));
const resetNginx = () => {
    $('[data-nginx-list]').replaceChildren(el('p', { class: 'empty', text: 'Select a server to list configurations.' }));
    $('[data-nginx-summary]').hidden = true;
    nginxLogs.reset();
};
const loadNginx = async () => {
    const socket = state.socket;
    const tab = state.nginxTab;
    const list = $('[data-nginx-list]');
    list.hidden = tab === 'logs';
    nginxLogRoot.hidden = tab !== 'logs';
    if (tab !== 'sites') $('[data-nginx-summary]').hidden = true;
    if (!connected()) return;
    if (tab === 'logs') return nginxLogs.load();
    list.replaceChildren(el('p', { class: 'empty', text: 'Loading…' }));
    try {
        const result = await operate(selectedProfile(), tab === 'sites'
            ? { action: 'nginx.list' }
            : { action: 'files.list', path: '/etc/nginx/templates' });
        if (socket !== state.socket || tab !== state.nginxTab) return;
        const entries = (tab === 'sites' ? result.items : result.entries
            .filter((entry) => entry.type === 'file')
            .map((entry) => ({
                name: entry.name,
                path: `${result.path.replace(/\/$/, '')}/${entry.name}`,
            })))
            .sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
        const summary = $('[data-nginx-summary]');
        summary.hidden = tab !== 'sites';
        if (tab === 'sites') {
            const enabled = entries.filter((entry) => entry.enabled).length;
            const disabled = entries.filter((entry) => entry.enabled === false).length;
            summary.replaceChildren(
                summaryCard('circle-check', 'ok', String(enabled), 'enabled sites'),
                summaryCard('circle-pause', '', String(disabled), 'disabled sites'),
            );
        }
        if (!entries.length) {
            list.replaceChildren(empty('globe', 'No configuration files found.'));
            return;
        }
        const cols = nginxCols[tab];
        const { root, tl } = makeTable(cols);
        entries.forEach((entry) => {
            const folder = entry.path.slice(0, entry.path.lastIndexOf('/'));
            const attrs = { tabindex: '0', role: 'button', 'data-nginx-file': entry.readPath ?? entry.path };
            const siteLabel = entry.enabled === null ? 'Listed' : entry.enabled ? 'Enabled' : 'Disabled';
            tl.append(tab === 'sites'
                ? tr([
                    el('div', null,
                        el('div', { class: 't1' }, dot(entry.enabled ? 'ok' : ''), entry.name),
                        el('div', { class: 'msub' }, pill(entry.enabled ? 'ok' : '', siteLabel), el('span', { text: folder }))),
                    el('span', { class: 't2', text: folder }),
                    pill(entry.enabled ? 'ok' : '', siteLabel),
                    el('div', { class: 'ra' }, entry.canToggle ? btn(entry.enabled ? 'circle-pause' : 'circle-play', entry.enabled ? 'Disable' : 'Enable', { 'data-nginx-toggle': entry.name, 'data-nginx-enable': String(!entry.enabled) }) : null),
                ], cols, attrs)
                : tr([
                    el('div', { class: 't1', text: entry.name }),
                    el('span', { class: 't2', text: folder }),
                ], cols, attrs));
        });
        list.replaceChildren(root);
    } catch (error) {
        if (socket === state.socket && tab === state.nginxTab)
            list.replaceChildren(el('p', { class: 'empty', text: `Could not list configurations: ${error.message ?? String(error)}` }));
    }
};
const nginxToggle = async (name, enable) => {
    if (!connected()) return;
    const socket = state.socket;
    try {
        await operate(selectedProfile(), { action: enable ? 'nginx.enable' : 'nginx.disable', name });
        toast(`${enable ? 'Enabled' : 'Disabled'} ${name}.`);
    } catch (error) {
        if (state.socket === socket) toast(error.message ?? String(error));
    } finally {
        if (state.socket === socket) loadNginx();
    }
};
const nginxRun = async (actionName, title) => {
    if (!connected()) return;
    const socket = state.socket;
    const options = { kind: 'dialog', size: 'lg' };
    try {
        const data = await operate(selectedProfile(), { action: actionName });
        if (state.socket === socket) showOutput(title, data.output, options);
    } catch (error) {
        if (state.socket === socket) showOutput(`${title} failed`, error.message ?? String(error), options);
    }
};
/* Small form in a sheet; Enter in a field submits. onSubmit may throw to keep the sheet open with a toast. */
const openForm = ({ title, subtitle, icon: iconName, body, label, onSubmit }) => {
    const sheet = ui.openSheet({
        title,
        subtitle,
        icon: iconName,
        size: 'sm',
        body,
        actions: [{ label: 'Cancel' }, { label, primary: true, onClick: onSubmit }],
    });
    body.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || !event.target.matches('input')) return;
        event.preventDefault();
        sheet.element.querySelector('[data-sheet-action="1"]').click();
    });
    body.querySelector('input')?.focus();
    return sheet;
};
const field = (label, attrs) =>
    el('label', { class: 'fld' }, el('span', { text: label }), el('input', { class: 'in', autocomplete: 'off', spellcheck: 'false', ...attrs }));
const fileBulk = mountFileBulk($('[data-file-list]'), {
    context: () => ({
        session: state.socket,
        directory: state.directory,
        entries: state.directoryEntries,
        ready: connected() && state.directoryLoaded && !state.directoryRequest,
    }),
    request: (body, options) => operate(selectedProfile(), body, options),
    download: transferDownload,
    refresh: () => {
        fileExplorer.invalidate();
        if (state.directoryLoaded && !state.directoryRequest) browseDirectory(state.directory);
    },
    openForm,
    field,
});
const openSslSheet = () => {
    if (!connected()) return;
    const body = el('div', { class: 'form-col' },
        field('Site name', { name: 'name', placeholder: 'example' }),
        field('Domain', { name: 'domain', placeholder: 'example.com' }));
    openForm({
        title: 'Set up SSL',
        icon: 'lock',
        body,
        label: 'Create certificate',
        onSubmit: async () => {
            const [name, domain] = ['name', 'domain'].map((key) => body.querySelector(`[name="${key}"]`).value.trim());
            if (!name || !domain) throw new Error('Enter a site name and a domain.');
            const data = await operate(selectedProfile(), { action: 'nginx.ssl', name, domain });
            toast(`Certificate created. ${data.output.trim()}`);
        },
    });
};
const openNewSiteSheet = () => {
    if (!connected()) return;
    const socket = state.socket;
    const kind = el('select', { class: 'in', name: 'kind' },
        el('option', { value: 'proxy', text: 'Reverse proxy' }), el('option', { value: 'static', text: 'Static files' }));
    const target = field('Upstream URL', { name: 'target', placeholder: 'http://127.0.0.1:3000' });
    const body = el('div', { class: 'form-col' },
        field('Site name', { name: 'name', placeholder: 'example' }),
        field('Domains (space separated)', { name: 'domains', placeholder: 'example.com www.example.com' }),
        el('label', { class: 'fld' }, el('span', { text: 'Type' }), kind),
        target);
    kind.addEventListener('change', () => {
        const proxy = kind.value === 'proxy';
        target.querySelector('span').textContent = proxy ? 'Upstream URL' : 'Root folder';
        target.querySelector('input').placeholder = proxy ? 'http://127.0.0.1:3000' : '/var/www/example';
    });
    openForm({
        title: 'New Nginx site',
        icon: 'globe',
        body,
        label: 'Create and enable',
        onSubmit: async () => {
            const args = Object.fromEntries([...body.querySelectorAll('[name]')].map((input) => [input.name, input.value.trim()]));
            const { name, path } = await operate(selectedProfile(), { action: 'nginx.create', ...args }, { label: `Create ${args.name}` });
            try {
                await operate(selectedProfile(), { action: 'nginx.enable', name }, { label: `Enable ${name}` });
                toast(`Created and enabled ${name}.`);
            } catch (error) {
                // The file stays in sites-available; open it so the reported error can be fixed.
                toast(`Created ${name}, but enabling failed: ${error.message ?? String(error)}`);
                if (state.socket === socket) editFile('files.read', path, $('[data-page-actions]'));
            } finally {
                if (state.socket === socket && state.view === 'nginx') loadNginx();
            }
        },
    });
};
const openRuleSheet = () => {
    if (!connected()) return;
    const select = (label, name, values) =>
        el('label', { class: 'fld' }, el('span', { text: label }),
            el('select', { class: 'in', name }, ...values.map((value) => el('option', { value, text: value, ...(value === 'tcp' || value === 'allow' ? { selected: '' } : {}) }))));
    const body = el('div', { class: 'form-col' },
        select('Action', 'action_type', ['allow', 'deny', 'reject', 'limit']),
        select('Protocol', 'protocol', ['any', 'tcp', 'udp']),
        field('From (IP/CIDR or any)', { name: 'from', placeholder: 'any' }),
        field('From port', { name: 'from_port', placeholder: 'any' }),
        field('To (IP/CIDR or any)', { name: 'to', placeholder: 'any' }),
        field('To port (80, 8000:8100, 80,443)', { name: 'to_port', placeholder: '443' }));
    openForm({
        title: 'Add firewall rule',
        icon: 'shield-check',
        body,
        label: 'Add rule',
        onSubmit: () => {
            const args = Object.fromEntries([...body.querySelectorAll('[name]')].map((input) => [input.name, input.value.trim()]));
            return runResourceAction('firewall', { label: 'Add rule', action: 'firewall.allow', args });
        },
    });
};
const exportRules = async () => {
    if (!connected()) return;
    const socket = state.socket;
    try {
        const { output } = await operate(selectedProfile(), { action: 'firewall.export' }, { label: 'Export firewall rules' });
        if (socket !== state.socket) return;
        const text = output.trim() ? `${output.trim()}\n` : '';
        const name = `ufw-rules-${selectedProfile().host.replace(/[^\w.-]/g, '_')}.txt`;
        const download = () => {
            const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
            const link = el('a', { href: url, download: name, hidden: true });
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 30_000);
        };
        // Native webviews ignore blob downloads, so the app offers Copy; the browser panel can also save the file.
        ui.openSheet({
            title: 'Export firewall rules',
            subtitle: `${text.split('\n').filter(Boolean).length} rules`,
            icon: 'download',
            kind: 'full',
            body: el('pre', { class: 'lines', text: text || 'No rules.' }),
            actions: [
                { label: 'Copy', icon: 'copy', onClick: () => writeClipboardText(text).then(() => toast('Copied.')) },
                ...(native ? [] : [{ label: 'Download', icon: 'download', primary: true, onClick: download }]),
            ],
        });
    } catch (error) {
        if (socket === state.socket) toast(error.message ?? String(error));
    }
};
/* Paste or load exported rules, review them in the text box, then add each with `ufw`; existing rules stay. */
const openImportSheet = () => {
    if (!connected()) return;
    const socket = state.socket;
    const text = el('textarea', { class: 'in', rows: '10', spellcheck: 'false', placeholder: 'allow from 0.0.0.0/0 to 0.0.0.0/0 port 443' });
    const summary = el('p', { class: 'dim' });
    const picker = el('input', { type: 'file', accept: '.txt,text/plain' });
    const update = () => {
        const rules = parseUfwImport(text.value);
        const rejected = rules.filter((rule) => rule.error);
        summary.textContent = `${rules.length - rejected.length} rules ready` + (rejected.length ? `, ${rejected.length} rejected: ${rejected[0].line.slice(0, 60)} (${rejected[0].error})` : '');
    };
    text.addEventListener('input', update);
    picker.addEventListener('change', async () => {
        const [file] = picker.files;
        if (!file) return;
        if (file.size > 1024 * 1024) return toast('Rules file exceeds 1 MiB.');
        text.value = await file.text();
        update();
    });
    update();
    const body = el('div', { class: 'form-col' }, el('label', { class: 'fld' }, el('span', { text: 'Rules file' }), picker),
        el('label', { class: 'fld' }, el('span', { text: 'Rules, one ufw rule per line' }), text), summary);
    openForm({
        title: 'Import firewall rules',
        icon: 'upload',
        body,
        label: 'Import',
        onSubmit: async () => {
            const rules = parseUfwImport(text.value);
            if (!rules.length) throw new Error('Enter at least one rule.');
            const results = [];
            for (const { line, error } of rules) {
                if (socket !== state.socket) break;
                if (error) { results.push(`FAILED  ${line}\n        ${error}`); continue; }
                try {
                    const { output } = await operate(selectedProfile(), { action: 'firewall.import', rule: line }, { label: 'Import firewall rule' });
                    results.push(`${/Skipping/.test(output) ? 'SKIPPED' : 'ADDED  '} ${line}`);
                } catch (failure) {
                    results.push(`FAILED  ${line}\n        ${failure.message ?? failure}`);
                }
            }
            if (socket !== state.socket) return;
            showOutput('Import firewall rules', results.join('\n'), { subtitle: `${results.filter((row) => row.startsWith('ADDED')).length} added` });
            loadInventory('firewall');
        },
    });
};
const openEditRuleSheet = async (item, args) => {
    if (!connected()) return;
    const socket = state.socket;
    try {
        const { expression: previous } = await operate(selectedProfile(), { action: 'firewall.rule', ...args });
        if (socket !== state.socket) return;
        const body = el('div', { class: 'form-col' }, field('UFW rule', { name: 'rule', value: previous, maxlength: '4096' }));
        openForm({
            title: 'Edit firewall rule',
            subtitle: `Rule ${item.id} · ${item.name}`,
            icon: 'pencil',
            body,
            label: 'Save rule',
            onSubmit: () => {
                if (socket !== state.socket) throw new Error('The active server changed. Reopen this rule to edit it.');
                const expression = body.querySelector('input').value.trim();
                if (!expression) throw new Error('Enter a UFW rule.');
                if (expression === previous) return true;
                return runResourceAction('firewall', {
                    label: 'Edit rule', action: 'firewall.edit', args: { ...args, previous, expression },
                }, item);
            },
        });
    } catch (error) {
        if (socket === state.socket) toast(error.message ?? String(error));
    }
};
const openNewFile = () => {
    if (!connected()) return;
    const body = el('div', { class: 'form-col' }, field('File name', { name: 'name', placeholder: 'notes.txt' }));
    openForm({
        title: 'New file',
        subtitle: state.directory,
        icon: 'file-plus',
        body,
        label: 'Create file',
        onSubmit: async (sheet) => {
            const input = body.querySelector('input');
            const name = input.value;
            if (!state.directoryLoaded || state.directoryRequest)
                throw new Error('Browse to a directory before creating a file.');
            if (!name || name === '.' || name === '..' || /[/\r\n]/.test(name))
                throw new Error('Enter a file name without slashes or line breaks.');
            const directory = state.directory;
            const socket = state.socket;
            sheet.close();
            if (await editFile('files.create', fileChild(directory, name), input) && state.socket === socket) {
                fileExplorer.invalidate();
                if (state.directory === directory && !state.directoryRequest) browseDirectory(directory);
            }
            return false;
        },
    });
};
const openNewDirectory = () => {
    if (!connected()) return;
    const body = el('div', { class: 'form-col' }, field('Directory name', { name: 'name', placeholder: 'backups' }));
    openForm({
        title: 'New directory',
        subtitle: state.directory,
        icon: 'folder-plus',
        body,
        label: 'Create directory',
        onSubmit: async (sheet) => {
            const name = body.querySelector('input').value;
            if (!state.directoryLoaded || state.directoryRequest)
                throw new Error('Browse to a directory before creating a directory.');
            if (!name || name === '.' || name === '..' || /[/\r\n]/.test(name))
                throw new Error('Enter a directory name without slashes or line breaks.');
            const directory = state.directory;
            const socket = state.socket;
            sheet.close();
            try {
                await operate(selectedProfile(), { action: 'files.mkdir', path: directory, name }, { label: `Create ${name}` });
                toast('Directory created.');
            } catch (error) {
                if (state.socket === socket) toast(error.message ?? String(error));
            }
            if (state.socket === socket) {
                fileExplorer.invalidate();
                if (state.directory === directory && !state.directoryRequest) browseDirectory(directory);
            }
            return false;
        },
    });
};
const updateEditorViewport = () => {
    const viewport = window.visualViewport;
    const panel = $('[data-file-editor]');
    if (viewport && window.matchMedia('(max-width: 760px)').matches) {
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
    if (!connected()) return false;
    if (action === 'files.preview' && archiveType(path)) {
        fileExplorer.openArchive(path);
        return true;
    }
    if (state.fileRequest || detaching) return false;
    const socket = state.socket;
    const saving = action === 'files.write';
    const previewing = action === 'files.preview';
    const args = { action, path };
    if (saving) {
        if (!state.hash || state.filePreview || state.fileHost !== state.active) return false;
        args.content = editor.getValue();
        args.expectedHash = state.hash;
    } else if (!(await canCloseFile())) return false;
    if (state.socket !== socket || state.fileRequest) return false;
    const request = operate(selectedProfile(), args);
    state.fileRequest = request;
    if (button instanceof HTMLButtonElement) button.disabled = true;
    else button.setAttribute('aria-busy', 'true');
    try {
        const data = await request;
        if (state.socket !== socket) return false;
        if (action === 'files.read' && await detachedFiles?.focus(editorHost(), data.path)) {
            closeFile();
            return true;
        }
        state.hash = previewing ? null : data.hash;
        if (saving) {
            state.savedContent = args.content;
            toast('File saved.');
        } else {
            state.filePreview?.dispose();
            state.filePreview = null;
            state.filePath = previewing ? path : data.path;
            state.fileHost = state.active;
            $('[data-file-name]').textContent = state.filePath;
            $('[data-file-editor-download]').hidden = false;
            $('[data-file-config]').hidden = !views.dnconfig?.canAdd();
            const preview = $('[data-file-preview]');
            const editButton = $('[data-file-edit]');
            preview.hidden = !previewing;
            $('[data-file-edit-area]').hidden = previewing;
            $('[data-file-undo]').hidden = previewing;
            $('[data-file-detach]').hidden = previewing || !detachedFiles;
            $('[data-operation="files.write"]').hidden = previewing;
            if (previewing) {
                state.filePreview = showFilePreview(preview, path, data);
            } else {
                editor.clearSearch();
                editor.setOption('mode', editorMode(data.path));
                editor.setOption(
                    'lineSeparator',
                    /^[^\r\n]*\r\n/.test(data.content) ? '\r\n' : null,
                );
                editor.setValue(data.content);
                editor.clearHistory();
                state.savedContent = editor.getValue();
            }
            editButton.hidden = !state.filePreview?.editable;
            const panel = $('[data-file-editor]');
            panel.hidden = false;
            if (!panel.open) panel.showModal();
            updateEditorViewport();
            if (!previewing) {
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
        if (button instanceof HTMLButtonElement) button.disabled = false;
        else button.removeAttribute('aria-busy');
    }
};
const renderKeyOptions = (form, selected = '') => {
    const options = [el('option', { value: '', text: 'Use a server-specific or local key' })];
    for (const key of state.sshKeys) options.push(el('option', { value: key.id, text: key.name }));
    if (selected && !state.sshKeys.some((key) => key.id === selected)) {
        options.push(el('option', { value: selected, text: 'Missing SSH key' }));
    }
    form.elements.keyId.replaceChildren(...options);
    form.elements.keyId.value = selected;
};
const syncAuthFields = (form) => {
    const key = form.elements.auth.value === 'key';
    const inline = key && !form.elements.keyId.value;
    $('[data-password-field]', form).hidden = key;
    $$('[data-key-field]', form).forEach((field) => {
        field.hidden = !key;
    });
    $$('[data-inline-key]', form).forEach((field) => {
        field.hidden = !inline;
    });
    const saved = state.profiles.find(
        (profile) => profile.id === form.elements.id.value,
    );
    $('[data-use-local-keys]', form).hidden = !(
        inline && saved?.auth === 'key' && saved.secret
    );
    form.elements.privateKey.disabled = form.elements.useLocalKeys.checked;
};
$('[data-file-editor]').addEventListener('cancel', async (event) => {
    event.preventDefault();
    if (!state.fileRequest && (await canCloseFile())) closeFile();
});
document.addEventListener('change', (event) => {
    if (event.target.matches('[data-file-upload-picker]')) {
        const files = [...event.target.files];
        event.target.value = '';
        uploadFiles(files, $('[data-file-upload]'));
    }
    const form = event.target.closest('[data-profile-form]');
    if (form && [form.elements.auth, form.elements.useLocalKeys, form.elements.keyId].includes(event.target))
        syncAuthFields(form);
});
const openSync = () => {
    $('[data-login-error]').textContent = '';
    $('[data-sync-dialog]').showModal();
};
const selectProfile = async (profile, view = 'host') => {
    if (!native) return needNative();
    if (state.active !== profile.id) {
        if (desktop && state.socket) return toast('Disconnect SSH before connecting to another server.');
        if (!(await canCloseFile())) return;
        if (desktop && state.socket) return;
        clearHost('', !desktop);
    } else if (state.socket?.expiresAt && state.socket.expiresAt <= Date.now()) {
        clearHost();
    }
    state.active = profile.id;
    if (connected()) {
        if (view === 'docker') views.docker?.setProject?.(null);
        showView(view);
    } else {
        state.pendingView = view;
        connect();
    }
};
const removeProfile = async (profile) => {
    if (!(await ui.confirmAction({
        title: `Delete ${profile.name}?`,
        message: 'The saved connection is removed from your vault.',
        confirmLabel: 'Delete',
    }))) return;
    try {
        await trackActivity('Remove server', () => changeProfile(profile.id, null));
    } catch (error) {
        toast(error.message);
    }
};
const refreshView = () => {
    if (inventories[state.view]) loadInventory(state.view);
    else if (state.view === 'nginx') loadNginx();
    else if (state.view === 'cron') views.cron.show();
};
const pageActs = {
    refresh: refreshView,
    'nginx-test': () => nginxRun('nginx.test', 'Configuration test'),
    'nginx-reload': () => nginxRun('nginx.reload', 'Reload Nginx'),
    'nginx-ssl': openSslSheet,
    'nginx-new': openNewSiteSheet,
    'firewall-add': openRuleSheet,
    'firewall-export': exportRules,
    'firewall-import': openImportSheet,
    'cron-add': () => views.cron.openAdd(),
};
const openServerSwitcher = () => {
    ui.openMenu({
        title: 'Switch server',
        icon: 'server',
        items: [
            ...state.profiles.map((profile) => ({
                icon: profile.id === state.active ? 'check' : 'server',
                label: profile.name,
                onSelect: () => selectProfile(profile),
            })),
            ...(state.profiles.length ? ['separator'] : []),
            { icon: 'layout-grid', label: 'All servers', onSelect: () => showView('servers') },
            { icon: 'plus', label: 'Add server', onSelect: () => openProfileDialog() },
        ],
    });
};
const openPageActions = () => {
    const nodes = [...$('[data-page-actions]').children];
    ui.openMenu({
        title: names[state.view],
        icon: pageIcons[state.view],
        items: nodes.map((node) => ({
            icon: node.querySelector('svg') ?? undefined,
            label: node.textContent.trim() || node.title || node.getAttribute('aria-label') || '',
            danger: node.classList.contains('dng'),
            onSelect: () => node.click(),
        })),
    });
};
const openMore = () => {
    const body = document.createElement('div');
    const grid = document.createElement('div');
    grid.className = 'more-grid';
    Object.keys(names).filter(visibleView).forEach((view) => {
        const tile = document.createElement('button');
        tile.type = 'button';
        tile.dataset.view = view;
        if (state.view === view) tile.setAttribute('aria-current', 'page');
        const label = document.createElement('span');
        label.textContent = names[view];
        tile.append(icon(pageIcons[view]), label);
        grid.append(tile);
    });
    const list = document.createElement('div');
    list.className = 'more-list';
    const row = (iconName, text, attributes, tag = 'button') => {
        const node = document.createElement(tag);
        if (tag === 'button') node.type = 'button';
        Object.entries(attributes).forEach(([key, value]) => node.setAttribute(key, value));
        node.append(icon(iconName), Object.assign(document.createElement('span'), { textContent: text }));
        list.append(node);
    };
    if (!panelMode) row('cloud', 'Vault sync', { 'data-sync-settings': '' });
    if (!$('[data-app-updates="open"]').hidden) row('download', 'App updates', { 'data-app-updates': 'open' });
    if (!$('[data-native-download]').hidden)
        row('download', 'Download app', { href: $('[data-native-download]').href, target: '_blank', rel: 'noopener noreferrer' }, 'a');
    if (state.socket && !panelMode) row('unplug', 'Disconnect', { 'data-disconnect': '' });
    const themes = document.createElement('div');
    themes.className = 'seg2';
    [['system', 'System', 'sun-moon'], ['light', 'Light', 'sun'], ['dark', 'Dark', 'moon']].forEach(([value, text, name]) => {
        const option = document.createElement('button');
        option.type = 'button';
        option.dataset.themeSet = value;
        option.setAttribute('aria-pressed', String(ui.getTheme() === value));
        option.append(icon(name), Object.assign(document.createElement('span'), { textContent: text }));
        themes.append(option);
    });
    body.append(grid, list, themes);
    body.style.display = 'contents';
    const sheet = ui.openSheet({ title: 'More', icon: 'layout-grid', body, kind: 'dialog', size: 'sm' });
    body.addEventListener('click', (event) => {
        if (event.target.closest('button, a') && !event.target.closest('[data-theme-set]')) sheet.close();
    });
};
const openPalette = () => {
    const page = (view) => ({
        group: 'Pages',
        icon: pageIcons[view],
        label: names[view],
        run: () => {
            if (view === 'docker') views.docker?.setProject?.(null);
            showView(view);
        },
    });
    ui.openPalette([
        ...Object.keys(names).filter(visibleView).map(page),
        ...(visibleView('servers') ? state.profiles : []).map((profile) => ({
            group: 'Servers',
            icon: 'server',
            label: profile.name,
            hint: `${profile.username}@${profile.host}`,
            run: () => selectProfile(profile),
        })),
        ...Object.values(views).flatMap((view) => view.commands?.() ?? []),
        ...(!panelMode ? [
            { group: 'Actions', icon: 'plus', label: 'Add server', run: () => openProfileDialog() },
            { group: 'Actions', icon: 'cloud', label: 'Vault sync', run: openSync },
        ] : []),
        ...['system', 'light', 'dark'].map((theme) => ({
            group: 'Actions',
            icon: { system: 'sun-moon', light: 'sun', dark: 'moon' }[theme],
            label: `Theme: ${theme[0].toUpperCase()}${theme.slice(1)}`,
            run: () => ui.setTheme(theme),
        })),
    ]);
};
const syncThemeControls = () => {
    const theme = ui.getTheme();
    $$('[data-theme-cycle]').forEach((button) => {
        setIcon(button, { system: 'sun-moon', light: 'sun', dark: 'moon' }[theme]);
        button.setAttribute('aria-label', `Theme: ${theme[0].toUpperCase()}${theme.slice(1)}`);
    });
    $$('[data-theme-set]').forEach((button) =>
        button.setAttribute('aria-pressed', String(button.dataset.themeSet === theme)),
    );
};
document.addEventListener('themechange', syncThemeControls);
document.addEventListener('keydown', (event) => {
    if (panelMode && !connected()) return;
    const terminalMenu = $('[data-terminal-new]');
    if (event.key === 'Escape' && terminalMenu.open) {
        event.preventDefault();
        terminalMenu.open = false;
        $('summary', terminalMenu).focus();
        return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !event.target.closest?.('.xterm')) {
        event.preventDefault();
        openPalette();
    }
    const target = event.target;
    if (!event.defaultPrevented && state.view === 'files' && $('[data-file-explorer]').hidden && connected() &&
        !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
        const filter = $('[data-file-filter]');
        const canNavigate = target === filter || !target.closest?.('input:not([type=checkbox]), textarea, select, [contenteditable], dialog, [role=menu], [role=tablist], .xterm, .CodeMirror');
        if (canNavigate) {
            if (!event.shiftKey && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
                event.preventDefault();
                moveFileActive(event.key === 'ArrowDown' ? 1 : -1);
                filter.focus();
                return;
            }
            const rowOpener = $('[data-file-list] [data-file-row][aria-selected=true] [data-file-open]');
            if (!event.shiftKey && event.key === 'Enter' && rowOpener && !target.closest?.('input[type=checkbox], button:not([data-file-open]), a, summary')) {
                event.preventDefault();
                (target.matches?.('[data-file-open]') ? target : rowOpener).click();
                if (!document.querySelector('dialog[open]')) filter.focus();
                return;
            }
            if (target !== filter && (event.key === 'Backspace' || ([...event.key].length === 1 && event.key !== ' '))) {
                event.preventDefault();
                filter.value = event.key === 'Backspace' ? [...filter.value].slice(0, -1).join('') : filter.value + event.key;
                filter.focus();
                renderFileEntries();
                return;
            }
            if (target === filter && !event.shiftKey && event.key === 'Backspace' && !filter.value && state.directoryLoaded && state.directory !== '/') {
                event.preventDefault();
                browseDirectory(fileParent(state.directory));
                return;
            }
        }
    }
    if (event.key === '/' && !target.closest?.('input, textarea, select, .xterm, .CodeMirror, dialog')) {
        const filter = $$('[data-screen]:not([hidden]) :is([data-server-search], [data-docker-filter], [data-systemd-search], [data-journal-search])').find((input) => input.offsetParent);
        if (filter) {
            event.preventDefault();
            filter.focus();
        }
    }
    if ((event.key === 'Enter' || event.key === ' ') && target.matches?.('.tr[tabindex]')) {
        event.preventDefault();
        target.click();
    }
});
document.addEventListener('input', (event) => {
    if (event.target.matches('[data-server-search]')) render();
    if (event.target.matches('[data-file-filter]')) renderFileEntries();
});
document.addEventListener('click', async (event) => {
    const terminalMenu = $('[data-terminal-new]');
    if (terminalMenu.open && !terminalMenu.contains(event.target)) terminalMenu.open = false;
    const row = event.target.closest('[data-file-entry], [data-nginx-file]');
    const button = event.target.closest('button');
    if (row && !event.target.matches('[data-file-select]') && (!button || button.matches('[data-file-open]'))) {
        if (row.dataset.nginxFile) await editFile('files.read', row.dataset.nginxFile, row);
        else if (row.dataset.fileType === 'parent') browseDirectory(fileParent(state.directory));
        else if (row.dataset.fileType === 'directory') browseDirectory(`${state.directory.replace(/\/$/, '')}/${row.dataset.fileEntry}`);
        else editFile('files.preview', `${state.directory.replace(/\/$/, '')}/${row.dataset.fileEntry}`, button ?? row);
        return;
    }
    if (!button) return;
    if (button.matches('[data-view]')) {
        if (button.dataset.view === 'docker') views.docker?.setProject?.(null);
        showView(button.dataset.view);
    }
    if (button.matches('[data-home]')) showView(connected() ? 'host' : 'servers');
    if (button.matches('[data-panel-restart-shell]')) state.socket?.restartShell?.();
    if (button.matches('[data-terminal-tab]')) activateTerminal(terminalTabs()[Number(button.dataset.terminalTab)]);
    if (button.matches('[data-terminal-close]')) closeTerminalTab(terminalTabs()[Number(button.dataset.terminalClose)]);
    if (button.matches('[data-terminal-open]') && connected()) {
        terminalMenu.open = false;
        $('summary', terminalMenu).focus();
        const action = button.dataset.terminalOpen;
        if (action === 'shell') openTerminalTab('Host shell', { independent: true });
        if (action === 'tmux') newTmuxSession(state.socket);
        if (action === 'attach') pickTmuxSession(state.socket);
    }
    if (button.matches('[data-palette]')) openPalette();
    if (button.matches('[data-server-switch]')) openServerSwitcher();
    if (button.matches('[data-more]')) openMore();
    if (button.matches('[data-fab]')) fabHandler?.();
    if (button.matches('[data-appbar-actions]')) openPageActions();
    if (button.matches('[data-theme-cycle]'))
        ui.setTheme({ system: 'light', light: 'dark', dark: 'system' }[ui.getTheme()]);
    if (button.matches('[data-theme-set]')) ui.setTheme(button.dataset.themeSet);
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
    if (button.matches('[data-terminal-tool]')) terminalTool(button.dataset.terminalTool);
    if (button.matches('[data-terminal-text]')) {
        activeTerminal().input(button.dataset.terminalText, true);
        activeTerminal().focus();
    }
    if (button.matches('[data-terminal-scroll]')) {
        activeTerminal().scrollPages(button.dataset.terminalScroll === 'up' ? -1 : 1);
    }
    if (button.matches('[data-add]')) openProfileDialog();
    if (button.matches('[data-close]')) $('[data-profile-dialog]').close();
    if (button.matches('[data-refresh]'))
        refresh()
            .then(() => toast('Vault refreshed.'))
            .catch((error) => toast(error.message));
    if (button.matches('[data-disconnect]') && (await canCloseFile())) clearHost();
    pageActs[button.dataset.pageAct]?.();
    if (button.dataset.composeEdit) {
        const { composeEdit: file, composeOverride: override, composeEnv: env } = button.dataset;
        if (!override && !env) await editFile('files.read', file, button);
        else
            ui.openMenu({
                title: 'Edit file',
                icon: 'pencil',
                items: [['Compose file', file, 'file-code'], ['Compose override', override, 'file-diff'], ['.env', env, 'file-cog']]
                    .filter(([, path]) => path)
                    .map(([label, path, iconName]) => ({ label, icon: iconName, onSelect: () => editFile('files.read', path, button) })),
            });
    }
    if (button.dataset.composeContainers != null) {
        views.docker?.setProject?.(button.dataset.composeContainers);
        showView('docker');
    }
    if (button.dataset.vmDetails) showVmDetails(button.dataset.vmDetails);
    if (button.dataset.vmEdit) editVmHardware(button.dataset.vmEdit);
    if (button.dataset.vmConsole) openVmConsole(button.dataset.vmConsole);
    if (button.dataset.nginxToggle) nginxToggle(button.dataset.nginxToggle, button.dataset.nginxEnable === 'true');
    const resource = resourceActions.get(button);
    if (resource?.operation.action === 'firewall.rule') openEditRuleSheet(resource.item, resource.operation.args);
    else if (resource)
        runResourceAction(resource.view, resource.operation, resource.item);
    if (button.matches('[data-operation="files.write"]')) editFile('files.write', state.filePath, button);
    if (button.matches('[data-file-config]')) views.dnconfig.addPaths([state.filePath]);
    if (button.matches('[data-file-edit]') && state.filePreview?.editable) editFile('files.read', state.filePath, button);
    if (button.matches('[data-file-path-edit]')) setPathEditing($('[data-file-path-form]').hidden);
    if (button.matches('[data-file-refresh]')) browseDirectory(state.directory, { fresh: true });
    if (button.matches('[data-file-new]')) openNewFile();
    if (button.matches('[data-file-new-dir]')) openNewDirectory();
    if (button.matches('[data-file-upload]')) {
        if (state.directoryLoaded && !state.directoryRequest) $('[data-file-upload-picker]').click();
        else toast('Browse to a directory before uploading files.');
    }
    if (button.matches('[data-file-explorer-open]')) {
        setFab(null);
        fileExplorer.open(state.directory);
    }
    if (button.dataset.fileDownload) downloadFile(fileChild(state.directory, button.dataset.fileDownload), button);
    if (button.matches('[data-file-editor-download]')) downloadFile(state.filePath, button);
    if (button.dataset.fileDir) browseDirectory(button.dataset.fileDir);
    if (button.matches('[data-file-undo]')) editor.undo();
    if (button.matches('[data-file-detach]')) await detachFile(button);
    if (button.matches('[data-nginx-tab]')) {
        state.nginxTab = button.dataset.nginxTab;
        $$('[data-nginx-tab]').forEach((tab) => tab.setAttribute('aria-selected', String(tab === button)));
        loadNginx();
    }
    if (button.matches('[data-file-parent]')) {
        const parent = state.directory.replace(/\/[^/]+\/?$/, '') || '/';
        browseDirectory(parent);
    }
    if (
        button.matches('[data-file-close]') &&
        !state.fileRequest &&
        (await canCloseFile())
    )
        closeFile();

    if (button.matches('[data-sync-settings]')) openSync();
    if (button.matches('[data-sync-close]')) $('[data-sync-dialog]').close();
    if (button.matches('[data-logout]')) {
        try {
            await trackActivity('Sign out of vault', signOut);
        } catch (error) {
            toast(error.message);
        }
    }
    const act = button.dataset.serverAct;
    const profile = act && state.profiles.find((item) => item.id === button.closest('.scard')?.dataset.id);
    if (!profile) return;
    if (act === 'open') selectProfile(profile);
    if (['terminal', 'files', 'docker'].includes(act)) selectProfile(profile, act);
    if (act === 'menu')
        ui.openMenu({
            title: profile.name,
            icon: 'server',
            items: [
                { icon: 'pencil', label: 'Edit', onSelect: () => openProfileDialog(profile) },
                { icon: 'trash-2', label: 'Remove', danger: true, onSelect: () => removeProfile(profile) },
            ],
        });
});
document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (form.closest('[data-host-trust], [data-terminal-paste]')) return;
    event.preventDefault();
    if (form.matches('[data-file-path-form]')) {
        await browseDirectory($('[data-file-path]').value);
        return;
    }
    if (form.matches('[data-login]')) {
        const button = $('button[type="submit"]', form);
        button.disabled = true;
        try {
            await trackActivity('Sign in to vault', () => signIn(
                form.elements.server.value,
                form.elements.password.value,
            ));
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
        if (payload.auth === 'key' && fields.get('keyId')) {
            payload.keyId = fields.get('keyId');
            payload.secret = '';
            delete payload.passphrase;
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
            await trackActivity('Save server', () => changeProfile(id, payload));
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
const renderSshKeys = mountSshKeys($('[data-ssh-keys]'), $('[data-ssh-key-dialog]'));
renderSshKeys([], []);
events.addEventListener('change', ({ detail }) => {
    applyProfiles(detail.profiles, detail.sshKeys);
    $$('[data-sync-status]').forEach((node) => {
        node.textContent = detail.status;
    });
    $('[data-logout]').hidden = !detail.signedIn;
});
$('[data-sync-dialog]').addEventListener('close', () => {
    $('[data-login] input[name="password"]').value = '';
});
$('[data-native-download]').hidden = native || panelMode;
hydrateIcons();
syncThemeControls();
renderTerminalFont();
const ctx = {
    operate: (body, options) => operate(selectedProfile(), body, options),
    ui,
    isConnected: connected,
    openFile: (path, button) => editFile('files.read', path, button),
    editorMode,
    openJournal: (unit) => {
        views.journal.setUnit(unit);
        showView('journal');
    },
    runInTerminal: (command) => {
        if (!connected()) return;
        const socket = state.socket;
        activateTerminal(socket, false);
        showView('terminal');
        fitTerminal();
        const send = () => sendTerminalInput(socket, { kind: 'text', input: `${command}\r` });
        if (!socket.shellReady) {
            socket.onShellReady = send;
            socket.restartShell();
        } else send();
        socket.terminal.focus();
    },
    openContainerTerminal: (id, name) => openTerminalTab(name, { containerId: id }),
    setPageActions,
    setFab,
    go: showView,
};
// Android back: close the top dialog, then climb folders, then pages; only Servers exits the app.
const goBack = () => {
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1);
    if (dialog) {
        const close = dialog.querySelector('[data-file-close], [data-sheet-close]');
        if (close) close.click();
        else if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
        return true;
    }
    if (state.view === 'files' && !$('[data-file-explorer]').hidden) {
        $('[data-file-explorer] [data-sync-close]').click();
        return true;
    }
    if (state.view === 'files' && state.directory !== '/') {
        browseDirectory(fileParent(state.directory));
        return true;
    }
    if (state.view === 'servers' || panelMode) return false;
    showView(state.view !== 'host' && connected() ? 'host' : 'servers');
    return true;
};
if (native) mountBiometricLock(toast);
if (native) onBackButtonPress(() => { if (!goBack()) exit(0); }).catch(() => {});
views.host = mountHostView($('[data-view-root="host"]'), ctx);
views.dnconfig = mountDnconfig($('[data-view-root="dnconfig"]'), ctx);
views.ci = mountCiView($('[data-view-root="ci"]'), ctx);
views.docker = mountDockerView($('[data-view-root="docker"]'), ctx);
views.processes = mountProcessesView($('[data-view-root="processes"]'), ctx);
views.systemd = mountSystemdView($('[data-view-root="systemd"]'), ctx);
views.cron = mountCronView($('[data-view-root="cron"]'), ctx);
views.journal = mountJournalView($('[data-view-root="journal"]'), ctx);
if (desktop) {
    $('[data-app]').setAttribute('data-desktop', '');
    $$('[data-server-switch]').forEach((button) => {
        const status = document.createElement('div');
        status.className = button.className;
        status.append(...button.querySelectorAll('[data-server-dot], [data-server-name], [data-server-status]'));
        button.replaceWith(status);
    });
}
if (panelMode) {
    $('[data-app]').hidden = true;
    $('[data-panel-sign-in]').hidden = false;
    $('[data-panel-access]').hidden = false;
    $$('[data-client-only], [data-sync-settings], [data-server-switch]').forEach((node) => { node.hidden = true; });
    mountPanel((profile) => {
        state.panelProfile = profile;
        state.active = profile?.id ?? null;
        if (profile) connect();
        else if (state.socket) clearHost();
    });
} else {
    showView('servers');
    if (native) initializeUpdates(detachedFiles?.guard ?? canCloseFile);
    initialize()
        .then((server) => {
            $('[data-login] input[name="server"]').value = server;
            refresh().catch(() => {});
        })
        .catch((error) => toast(error.message || 'Local vault storage is unavailable.'));
    setInterval(() => refresh().catch(() => {}), 5000);
    window.addEventListener('online', () => refresh().catch(() => {}));
    if (!native && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
}
