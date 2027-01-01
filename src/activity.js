/* Contract: show UI actions and concurrent operations in the bottom activity bar. */
import { openSheet } from './ui.js';

const pending = new Set();
const recent = [];
const stacks = {
    files: 'files', nginx: 'Nginx', vm: 'virtual machine', host: 'host',
    docker: 'Docker', compose: 'Compose', firewall: 'firewall', systemd: 'systemd',
    journal: 'journal', service: 'service',
};
const labels = {
    'files.list': 'Browse files',
    'files.tree': 'Browse files',
    'files.size': 'Calculate directory sizes',
    'files.mkdir': 'Create directory',
    'files.copy': 'Copy file or directory',
    'files.move': 'Move file or directory',
    'files.rename': 'Rename file or directory',
    'files.delete': 'Delete file or directory',
    'files.mode': 'Read file permissions',
    'files.chmod': 'Change file permissions',
    'files.archive': 'Read archive',
    'files.extract': 'Extract archive',
    'files.localList': 'Browse local files',
    'files.read': 'Open file',
    'files.create': 'Create file',
    'files.write': 'Save file',
    'files.preview': 'Load file preview',
    'files.upload': 'Upload file',
    'files.download': 'Download file',
    'files.sync': 'Copy with rsync',
    'host.kill': 'Signal process',
    'nginx.log-files': 'Find Nginx logs',
    'nginx.logs': 'Read Nginx log',
    'nginx.log-clear': 'Clear Nginx log',
    'nginx.templates': 'List Nginx templates',
    'journal.query': 'Search journal',
    'cron.list': 'Load cron jobs',
    'cron.save': 'Save cron job',
    'cron.toggle': 'Toggle cron job',
    'cron.delete': 'Delete cron job',
    'ssh-host.keys-read': 'Load authorized keys',
    'ssh-host.keys-write': 'Save authorized keys',
    'ssh-host.generate': 'Generate SSH key',
    'ssh-host.config-read': 'Load SSHD configuration',
    'ssh-host.config-write': 'Save SSHD configuration',
    'users.list': 'Load users',
    'users.add': 'Add user',
    'users.delete': 'Remove user',
    'users.password': 'Change password',
    'users.lock': 'Change password lock',
    'users.shell': 'Change shell',
    'users.groups': 'Edit user groups',
    'users.group-add': 'Add group',
    'users.group-delete': 'Remove group',
    'vm.config': 'Load VM hardware',
    'vm.cpu': 'Change VM CPU',
    'vm.memory': 'Change VM memory',
    'vm.autostart': 'Change VM autostart',
    'vm.disk.resize': 'Resize VM disk',
    'vm.disk.add': 'Add VM disk',
    'vm.disk.remove': 'Detach VM disk',
    'vm.media': 'Change VM CD-ROM media',
    'vm.net.add': 'Add VM network interface',
    'vm.net.update': 'Change VM network interface',
    'vm.net.remove': 'Remove VM network interface',
    'vm.define': 'Save VM XML',
    'systemd.list': 'Load systemd units',
    'systemd.files': 'Find unit files',
    'systemd.daemon-reload': 'Reload systemd configuration',
};

export function operationLabel({ action, name, verb }) {
    if (labels[action]) return labels[action];
    if (action === 'systemd.unit' && verb && name)
        return `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${name}`;
    const [area, ...operation] = action.split('.');
    const operationName = operation.join(' ').replaceAll('-', ' ');
    return [operationName.charAt(0).toUpperCase() + operationName.slice(1), stacks[area] ?? area].filter(Boolean).join(' ');
}

let lastClick;
let renderHistory;
let dialogBar;
const openDialogs = new Set();
const describe = (item) => {
    if (!item) return 'Ready';
    if (item.status === 'Running' && item.progress !== undefined) return `${item.label} · ${item.progress}%`;
    return `${item.label} · ${item.status}`;
};

function paint() {
    const current = [...pending].at(-1) ?? lastClick ?? recent[0];
    const text = pending.size > 1 ? `${pending.size} running · ${describe(current)}` : describe(current);
    const dialog = [...openDialogs].filter((node) => node.isConnected && node.open).at(-1);
    const container = dialog?.hasAttribute('data-activity-history') ? null : dialog?.querySelector(':scope > .dlg') ?? dialog;
    if (container && current) {
        if (!dialogBar) {
            dialogBar = document.createElement('div');
            dialogBar.className = 'activity-bar activity-dialog-bar';
            dialogBar.dataset.activityBar = '';
            const progress = document.createElement('progress');
            progress.max = 100;
            progress.setAttribute('aria-label', 'Activity progress');
            const label = document.createElement('span');
            label.dataset.activityLabel = '';
            label.setAttribute('role', 'status');
            dialogBar.append(progress, label);
        }
        if (dialogBar.parentNode !== container) container.append(dialogBar);
    } else dialogBar?.remove();
    document.querySelectorAll('[data-activity-bar]').forEach((bar) => {
        const label = bar.querySelector('[data-activity-label]');
        if (label.textContent !== text) label.textContent = text;
        const progress = bar.querySelector('progress');
        progress.hidden = !current || current.status === 'Selected';
        if (current?.status === 'Running' && current.progress === undefined) progress.removeAttribute('value');
        else progress.value = current?.status === 'Failed' ? 0 : current?.status === 'Running' ? current.progress : 100;
        bar.dataset.activityState = current?.status ?? '';
    });
    renderHistory?.();
}

export function startActivity(label) {
    const item = { label, status: 'Running' };
    lastClick = null;
    pending.add(item);
    paint();
    const finish = (status) => {
        if (!pending.delete(item)) return;
        item.status = status;
        recent.unshift(item);
        recent.splice(30);
        lastClick = null;
        paint();
    };
    return {
        report(completed, total) {
            if (!pending.has(item) || !(total > 0) || !Number.isFinite(completed)) return;
            const next = Math.min(100, Math.max(0, Math.floor(completed / total * 100)));
            if (item.progress === next) return;
            item.progress = next;
            paint();
        },
        complete: () => finish('Complete'),
        fail(error) {
            if (!pending.has(item)) return;
            const message = typeof error === 'string' ? error : error?.message;
            const detail = typeof message === 'string' ? message.trim() : '';
            item.error = detail.length > 8192 ? `…\n${detail.slice(-8192)}` : detail;
            finish('Failed');
        },
        cancel: () => finish('Canceled'),
    };
}

export async function trackActivity(label, callback) {
    const activity = startActivity(label);
    try {
        const result = await callback(activity.report);
        activity.complete();
        return result;
    } catch (error) {
        if (error?.name === 'AbortError') activity.cancel();
        else activity.fail(error);
        throw error;
    }
}

export function resetActivity() {
    pending.clear();
    recent.length = 0;
    lastClick = null;
    paint();
}

function showHistory() {
    const list = document.createElement('ul');
    list.className = 'activity-list';
    renderHistory = () => {
        const items = [...pending].reverse().concat(recent);
        list.replaceChildren(...(items.length ? items : [{ label: 'No operations yet' }]).map((item) => {
            const row = document.createElement('li');
            row.textContent = item.status ? describe(item) : item.label;
            if (item.status === 'Running') {
                const bar = document.createElement('progress');
                bar.max = 100;
                bar.setAttribute('aria-label', item.label);
                if (item.progress !== undefined) bar.value = item.progress;
                row.append(bar);
            }
            if (item.error) {
                const detail = document.createElement('div');
                detail.className = 'activity-error';
                detail.textContent = item.error;
                row.append(detail);
            }
            return row;
        }));
    };
    const { element } = openSheet({ title: 'Activity', icon: 'activity', body: list });
    element.dataset.activityHistory = '';
    element.addEventListener('close', () => { renderHistory = null; }, { once: true });
    renderHistory();
}

new MutationObserver((changes) => {
    for (const { target } of changes) {
        if (!(target instanceof HTMLDialogElement)) continue;
        openDialogs.delete(target);
        if (target.open) openDialogs.add(target);
    }
    paint();
}).observe(document.body, { attributes: true, attributeFilter: ['open'], subtree: true });

document.addEventListener('click', (event) => {
    const target = event.target instanceof Element && event.target.closest('button, a[href], [role="button"], [role="menuitem"]');
    if (!target || target.disabled || target.getAttribute('aria-disabled') === 'true') return;
    if (target.matches('[data-activity-open]')) {
        showHistory();
        return;
    }
    const label = (target.getAttribute('aria-label') || target.title || target.textContent).trim().replace(/\s+/g, ' ');
    if (!label) return;
    lastClick = { label: label.slice(0, 160), status: 'Selected' };
    paint();
}, true);
