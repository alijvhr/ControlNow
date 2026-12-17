/* Contract: install dnconfig, run setup items, and manage repositories on the connected host. */
import { dnconfigRepository, dnconfigSetupItems } from '../dnconfig-operations.js';
import { btn, el, ib, lbl } from './kit.js';

export function mountDnconfig(root, ctx) {
    const installed = el('div');
    const available = el('div');
    const status = el('p', { class: 'dim', role: 'status' });
    const output = el('pre', { class: 'lines', hidden: true });
    const loadCatalog = btn('search', 'Load repositories');
    const token = el('input', { class: 'in', type: 'password', autocomplete: 'off', spellcheck: 'false', maxlength: 512 });
    const setup = btn('download', 'Install dnconfig', {}, 'pri');
    setup.addEventListener('click', () => run('install-defaults'));
    const setupButtons = Object.entries(dnconfigSetupItems).map(([item, { label }]) => {
        const button = btn('play', label);
        button.addEventListener('click', () => run('setup', item));
        return button;
    });
    const setupCard = el('div', { class: 'card', hidden: true },
        el('div', { class: 'sec' }, lbl('settings-2', 'Setup items')),
        ...setupButtons.map((button) => el('div', { class: 'prow' }, button)));
    const installedCard = el('div', { class: 'card', hidden: true },
        el('div', { class: 'sec' }, lbl('settings-2', 'Installed repositories')), installed);
    const availableCard = el('div', { class: 'card', hidden: true },
        el('div', { class: 'sec' }, lbl('package', 'Available repositories'), loadCatalog), available);
    root.classList.add('v-view');
    root.append(
        el('div', { class: 'card' },
            el('div', { class: 'sec' }, lbl('download', 'dnconfig setup'), setup),
            el('div', { class: 'prow dim', text: 'Includes Initial Configuration and the config-ubuntu repository.' }),
            el('div', { class: 'prow' }, el('label', { class: 'fld' }, el('span', { text: 'Gitea repository token' }), token))),
        setupCard,
        installedCard,
        availableCard,
        status,
        output,
    );

    let scope = Symbol();
    let detected = false;
    let checking = false;
    let busy = false;
    let repositories = [];
    let changes = new Map();

    function actions() {
        if (root.hidden) return;
        if (!detected) return ctx.setPageActions([]);
        const refresh = ib('refresh-cw', 'Refresh dnconfig status', { disabled: busy });
        const pull = btn('download', 'Pull updates', { disabled: busy });
        const sync = btn('refresh-cw', 'Sync all', { disabled: busy || !changes.size });
        const update = btn('package', 'Update dnconfig', { disabled: busy });
        refresh.addEventListener('click', () => run('status'));
        pull.addEventListener('click', () => run('pull'));
        sync.addEventListener('click', () => run('sync'));
        update.addEventListener('click', () => run('self-update'));
        ctx.setPageActions([refresh, pull, sync, update]);
    }

    function render() {
        const row = (name, detail, action) => el('div', { class: 'prow' }, el('div', {}, name, detail), action);
        installedCard.hidden = availableCard.hidden = setupCard.hidden = !detected;
        setup.disabled = busy || checking;
        token.disabled = busy;
        setupButtons.forEach((button) => { button.disabled = busy; });
        loadCatalog.disabled = busy;
        installed.replaceChildren(...[...changes].map(([repository, { revision, files }]) => {
            const sync = btn('refresh-cw', 'Sync', { disabled: busy, 'aria-label': `Sync ${repository}` });
            sync.addEventListener('click', () => run('sync', repository));
            return row(repository, [
                el('small', { text: revision ? `Revision ${revision}` : 'Revision unavailable' }),
                files.length ? el('pre', { class: 'lines', text: files.join('\n') }) : el('small', { text: 'No local changes' }),
            ], sync);
        }));
        if (!installed.children.length && !busy) installed.append(row('No installed repositories.', null));
        available.replaceChildren(...repositories.filter((repo) => !changes.has(repo)).map((repository) => {
            const install = btn('plus', 'Install', { disabled: busy, 'aria-label': `Install ${repository}` });
            install.addEventListener('click', () => run('install', repository));
            return row(repository, null, install);
        }));
        if (repositories.length && !available.children.length) available.append(row('All listed repositories are installed.', null));
        actions();
    }

    async function readStatus() {
        const { output } = await ctx.operate({ action: 'dnconfig.status' }, { label: 'Read dnconfig status' });
        const result = new Map();
        let current;
        for (const line of output.split(/\r?\n/)) {
            const match = /^== (\S+) \(([a-f0-9]*)\)$/.exec(line);
            if (match && dnconfigRepository.test(match[1])) {
                current = { revision: match[2], files: [] };
                result.set(match[1], current);
            } else if (current && line) {
                current.files.push(line);
            }
        }
        return result;
    }

    async function run(action, selection) {
        if (busy || checking || (action !== 'install-defaults' && !detected) || !ctx.isConnected()) return;
        const request = scope;
        const item = action === 'setup' ? selection : undefined;
        const repository = action === 'setup' ? undefined : selection;
        const repositoryToken = token.value.trim() || undefined;
        if (action === 'install-defaults' && !repositoryToken) {
            status.textContent = 'Enter a Gitea repository token to install config-ubuntu.';
            token.focus();
            return;
        }
        const confirmation = {
            'install-defaults': ['Install dnconfig with Ubuntu defaults?', 'This applies Initial Configuration and installs config-ubuntu on the connected host.'],
            setup: [`Run ${dnconfigSetupItems[item]?.label}?`, 'This installs system packages and can modify services on the connected host.'],
            pull: ['Pull configuration updates?', 'dnconfig can update live files and reload affected services.'],
            sync: [`Sync ${repository ?? 'all installed repositories'}?`, 'dnconfig commits local changes, integrates remote changes, pushes to Gitea and reloads affected services.'],
            install: [`Install ${repository}?`, 'dnconfig installs the repository into the live filesystem and runs its setup steps.'],
            'self-update': ['Update dnconfig?', 'dnconfig replaces its installed executable with the latest release.'],
        }[action];
        if (confirmation && !(await ctx.ui.confirmAction({ title: confirmation[0], message: confirmation[1] }))) return;
        if (request !== scope || busy || !ctx.isConnected()) return;

        busy = true;
        status.textContent = 'Running dnconfig…';
        output.hidden = true;
        render();
        try {
            if (action === 'status') {
                const result = await readStatus();
                if (request === scope) changes = result;
            } else {
                const result = await ctx.operate(
                    {
                        action: `dnconfig.${action}`,
                        repository,
                        item,
                        token: ['install-defaults', 'list', 'pull', 'sync', 'install'].includes(action) ? repositoryToken : undefined,
                    },
                    { label: `dnconfig ${action}` },
                );
                if (request !== scope) return;
                if (action === 'list') {
                    repositories = [...new Set(result.output.split(/\r?\n/).filter((repo) => dnconfigRepository.test(repo)))];
                    if (!repositories.length) status.textContent = 'No available repositories found.';
                } else {
                    output.textContent = result.output.trim() || 'Command completed.';
                    output.hidden = false;
                    if (action !== 'install-defaults') {
                        const next = await readStatus();
                        if (request === scope) changes = next;
                    }
                }
            }
            if (request === scope && status.textContent === 'Running dnconfig…') status.textContent = '';
        } catch (error) {
            if (request === scope) status.textContent = error.message ?? String(error);
        } finally {
            if (request === scope && action === 'install-defaults') {
                try {
                    const { available } = await ctx.operate({ action: 'dnconfig.probe' }, { background: true });
                    if (request === scope) {
                        detected = available;
                        if (available) {
                            const next = await readStatus();
                            if (request === scope) changes = next;
                        }
                    }
                } catch (error) {
                    if (request === scope && !status.textContent) status.textContent = error.message ?? String(error);
                }
            }
            if (request === scope) {
                busy = false;
                render();
            }
        }
    }
    loadCatalog.addEventListener('click', () => run('list'));

    return {
        async detect() {
            if (detected || checking || busy || !ctx.isConnected()) return;
            const request = scope;
            checking = true;
            render();
            try {
                const { available } = await ctx.operate({ action: 'dnconfig.probe' }, { background: true });
                if (scope === request) detected = available;
            } catch {
                // The next connection check can retry the probe.
            } finally {
                if (scope === request) {
                    checking = false;
                    render();
                    if (detected && !root.hidden) run('status');
                }
            }
        },
        reset() {
            scope = Symbol();
            detected = false;
            checking = false;
            busy = false;
            token.value = '';
            repositories = [];
            changes = new Map();
            status.textContent = '';
            output.hidden = true;
            output.textContent = '';
            render();
        },
        show() {
            render();
            if (detected) run('status');
            else this.detect();
        },
    };
}
