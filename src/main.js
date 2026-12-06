/* Contract: authenticated workspace backed by /api profiles, actions, events and terminal. */
import './style.css';
import '@xterm/xterm/css/xterm.css';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const state = { profiles: [], revision: 0, active: null, view: 'overview', socket: null, hash: null, filePath: null, events: null };
const names = { overview: ['Overview', 'Everything you need to manage your servers, in one place.'], terminal: ['Terminal', 'Your server shell, right here in your browser.'], docker: ['Docker & Compose', 'Keep your containers and services moving.'], files: ['Files', 'Browse and edit files on your server.'], vms: ['Virtual machines', 'Manage your virtual machines from one place.'], nginx: ['Nginx', 'Manage your sites and web server.'], firewall: ['Firewall', 'Keep an eye on your server’s firewall.'] };
const api = async (url, options = {}) => {
    const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
};
const toast = (message) => { const el = $('[data-toast]'); el.textContent = message; el.hidden = false; clearTimeout(toast.timer); toast.timer = setTimeout(() => { el.hidden = true; }, 4000); };
const render = () => {
    const list = $('[data-server-list]'); list.replaceChildren();
    $('[data-server-count]').textContent = state.profiles.length;
    const active = state.profiles.find((profile) => profile.id === state.active);
    $('[data-active-name]').textContent = active?.name || 'None';
    $('[data-empty]').hidden = state.profiles.length > 0;
    state.profiles.forEach((profile) => {
        const card = $('[data-server-template]').content.firstElementChild.cloneNode(true);
        card.dataset.id = profile.id;
        $('strong', card).textContent = profile.name;
        $('small', card).textContent = `${profile.username}@${profile.host}:${profile.port}`;
        $('.server-badge', card).textContent = profile.id === state.active ? 'SELECTED' : 'SELECT SERVER';
        card.classList.toggle('selected', profile.id === state.active);
        list.append(card);
    });
};
const loadProfiles = async () => {
    const data = await api('/api/profiles');
    state.profiles = data.profiles; state.revision = data.revision;
    if (!state.profiles.some((profile) => profile.id === state.active)) state.active = state.profiles[0]?.id || null;
    render();
};
const start = async () => {
    await loadProfiles();
    state.events?.close(); state.events = new EventSource('/api/events');
    state.events.onopen = () => { $('[data-sync-status]').textContent = 'Synced'; };
    state.events.onerror = () => { $('[data-sync-status]').textContent = 'Reconnecting'; };
    state.events.onmessage = (event) => { try { if (JSON.parse(event.data).revision !== state.revision) loadProfiles().catch((error) => toast(error.message)); } catch { /* Ignore malformed events. */ } };
};
const showView = (view) => {
    state.view = view;
    $$('[data-screen]').forEach((screen) => { screen.hidden = screen.dataset.screen !== view; });
    $$('[data-view]').forEach((button) => { if (button.dataset.view === view) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current'); });
    $('[data-title]').textContent = names[view][0]; $('[data-page-name]').textContent = names[view][0]; $('[data-description]').textContent = names[view][1];
    document.body.classList.remove('menu-open');
    if (view === 'terminal') setTimeout(() => fit.fit(), 0);
};
const terminal = new Terminal({ cursorBlink: true, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 13, theme: { background: '#10171c', foreground: '#dce8d7', cursor: '#c9eb76' } });
const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open($('[data-terminal]')); terminal.writeln('Select a server and connect to start a shell.');
terminal.onData((input) => { if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify({ input })); });
terminal.onResize(({ cols, rows }) => { if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify({ cols, rows })); });
window.addEventListener('resize', () => { if (state.view === 'terminal') fit.fit(); });
const connect = () => {
    if (!state.active) return toast('Select a server first.');
    state.socket?.close(); terminal.clear(); fit.fit();
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/api/hosts/${encodeURIComponent(state.active)}/terminal`); state.socket = socket;
    socket.onopen = () => { $('[data-terminal-label]').textContent = 'TERMINAL · CONNECTED'; socket.send(JSON.stringify({ cols: terminal.cols, rows: terminal.rows })); terminal.focus(); };
    socket.onmessage = (event) => { try { const data = JSON.parse(event.data); if (data.output) terminal.write(data.output); if (data.error) terminal.writeln(`\r\n${data.error}`); } catch { terminal.writeln('\r\nInvalid terminal response.'); } };
    socket.onclose = () => { if (state.socket === socket) $('[data-terminal-label]').textContent = 'TERMINAL · DISCONNECTED'; };
};
const action = async (button) => {
    if (!state.active) return toast('Select a server first.');
    const screen = button.closest('[data-screen]'); const actionName = button.dataset.operation; const args = {};
    $$('[data-arg]', screen).forEach((input) => { if (input.value) args[input.dataset.arg] = input.type === 'number' ? Number(input.value) : input.value; });
    if (actionName.startsWith('docker.') && args.target) { args.container = args.target; delete args.target; }
    if (actionName.startsWith('vm.') && args.target) { args.name = args.target; delete args.target; }
    if (actionName.startsWith('files.')) {
        args.path = $('[data-file-path]').value;
        if (actionName === 'files.write') {
            if (!state.hash || state.filePath !== args.path) return toast('Open the file before saving it.');
            args.content = $('[data-file-content]').value; args.expectedHash = state.hash;
        }
    }
    button.disabled = true;
    try {
        const data = await api(`/api/hosts/${encodeURIComponent(state.active)}/action`, { method: 'POST', body: JSON.stringify({ action: actionName, ...args }) });
        if (actionName === 'files.read') { $('[data-file-content]').value = data.content; state.hash = data.hash; state.filePath = data.path; }
        if (actionName === 'files.write') { state.hash = data.hash; toast('File saved.'); }
        const output = $('[data-output]', screen);
        output.textContent = data.output ?? (data.entries ? JSON.stringify(data.entries, null, 2) : actionName === 'files.read' ? `Opened ${data.path}` : `Saved ${data.path}`);
    } catch (error) { toast(error.message); } finally { button.disabled = false; }
};
document.addEventListener('click', async (event) => {
    const button = event.target.closest('button'); if (!button) return;
    if (button.matches('[data-view]')) showView(button.dataset.view);
    if (button.matches('[data-menu]')) document.body.classList.toggle('menu-open');
    if (button.matches('[data-add]')) { const form = $('[data-profile-form]'); form.reset(); form.elements.id.value = ''; $('[data-dialog-title]').textContent = 'Add a server'; $('[data-profile-error]').textContent = ''; $('[data-profile-dialog]').showModal(); }
    if (button.matches('[data-close]')) $('[data-profile-dialog]').close();
    if (button.matches('[data-refresh]')) loadProfiles().then(() => toast('Servers refreshed.')).catch((error) => toast(error.message));
    if (button.matches('[data-terminal-connect]')) connect();
    if (button.matches('[data-operation]')) action(button);
    if (button.matches('[data-logout]')) { try { await api('/api/logout', { method: 'POST' }); state.events?.close(); state.socket?.close(); $('[data-auth]').hidden = false; } catch (error) { toast(error.message); } }
    const card = button.closest('.server-card'); if (!card) return;
    const profile = state.profiles.find((item) => item.id === card.dataset.id);
    if (button.matches('.server-select')) { if (state.active !== profile.id) { state.socket?.close(); state.hash = null; state.filePath = null; } state.active = profile.id; render(); toast(`${profile.name} selected.`); }
    if (button.matches('.server-edit')) { const form = $('[data-profile-form]'); form.reset(); Object.entries(profile).forEach(([key, value]) => { if (form.elements[key] && key !== 'secret' && key !== 'passphrase') { if (form.elements[key].type === 'checkbox') form.elements[key].checked = Boolean(value); else form.elements[key].value = value; } }); $('[data-dialog-title]').textContent = 'Edit server'; $('[data-profile-error]').textContent = ''; $('[data-profile-dialog]').showModal(); }
    if (button.matches('.server-delete') && confirm(`Delete ${profile.name} from your vault?`)) { try { const data = await api(`/api/profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE', body: JSON.stringify({ revision: state.revision }) }); state.profiles = data.profiles; state.revision = data.revision; if (state.active === profile.id) { state.socket?.close(); state.active = state.profiles[0]?.id || null; } render(); } catch (error) { toast(error.message); loadProfiles().catch(() => {}); } }
});
document.addEventListener('submit', async (event) => {
    event.preventDefault(); const form = event.target;
    if (form.matches('[data-login]')) { try { await api('/api/login', { method: 'POST', body: JSON.stringify({ password: form.elements.password.value }) }); form.reset(); $('[data-auth]').hidden = true; await start(); } catch (error) { $('[data-login-error]').textContent = error.message; } }
    if (form.matches('[data-profile-form]')) {
        const fields = new FormData(form); const id = fields.get('id') || crypto.randomUUID();
        const payload = { name: fields.get('name'), host: fields.get('host'), port: Number(fields.get('port')), username: fields.get('username'), fingerprint: fields.get('fingerprint'), auth: fields.get('auth'), persistent: form.elements.persistent.checked, revision: state.revision };
        if (fields.get('secret')) payload.secret = fields.get('secret');
        if (fields.get('clearPassphrase')) payload.passphrase = ''; else if (fields.get('passphrase')) payload.passphrase = fields.get('passphrase');
        try { const data = await api(`/api/profiles/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) }); state.profiles = data.profiles; state.revision = data.revision; state.active ||= id; render(); $('[data-profile-dialog]').close(); toast('Server saved.'); } catch (error) { $('[data-profile-error]').textContent = error.message; }
    }
});
api('/api/session').then((session) => { $('[data-auth]').hidden = session.authenticated; if (session.authenticated) return start(); }).catch((error) => { $('[data-auth]').hidden = false; $('[data-login-error]').textContent = error.message; });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
