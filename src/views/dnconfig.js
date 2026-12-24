/* Contract: install dnconfig, save/change/forget the Gitea token, run setup items, filter and manage repositories, compare/push/discard changed files and add files on the connected host. */
import CodeMirror from 'codemirror';
import DiffMatchPatch from 'diff-match-patch';
import 'codemirror/addon/merge/merge.js';
import 'codemirror/addon/merge/merge.css';
import { dnconfigAuthenticated, dnconfigRepository, dnconfigSetupItems } from '../dnconfig-operations.js';
import { icon } from '../icons.js';
import { deviceId, openText, sealText } from '../profiles.js';
import { btn, el, empty, ib, lbl, pill } from './kit.js';

// The merge addon reads these globals when it computes a diff.
Object.assign(globalThis, { diff_match_patch: DiffMatchPatch, DIFF_DELETE: -1, DIFF_INSERT: 1, DIFF_EQUAL: 0 });
const childPath = (directory, name) => `${directory === '/' ? '' : directory}/${name}`;
const parentPath = (path) => path.slice(0, path.lastIndexOf('/')) || '/';
// `git status -s` letters, worktree side first: what happened to the file on this server.
const STATES = { M: ['warn', 'Modified'], D: ['bad', 'Deleted'], A: ['info', 'Added'], R: ['info', 'Renamed'], T: ['warn', 'Type changed'], U: ['bad', 'Conflict'] };
const fileState = (code) => STATES[code[1].trim() || code[0]] ?? ['', code.trim()];
// Quoted (special characters) and renamed entries are listed but need the terminal.
const plainPath = (line) => (line.slice(3).startsWith('"') || line.includes(' -> ') ? null : `/${line.slice(3)}`);

export function mountDnconfig(root, ctx) {
    const changed = el('div');
    const repos = el('div');
    const filter = el('input', { type: 'search', placeholder: 'Filter repositories', 'aria-label': 'Filter repositories', autocomplete: 'off', spellcheck: 'false' });
    const filterRow = el('div', { class: 'prow dn-filter' }, el('label', { class: 'search' }, icon('search'), filter));
    const tokenRow = el('div', { class: 'prow' });
    const tokenSaved = el('div', { class: 'prow', hidden: true });
    const summary = el('div', { class: 'dn-pills' });
    const status = el('p', { class: 'dim', role: 'status' });
    const output = el('pre', { class: 'lines' });
    const outputBox = el('details', { class: 'card dn-box', hidden: true }, el('summary', {}, lbl('terminal', 'Last output')), output);
    const loadCatalog = btn('search', 'Load list');
    const token = el('input', { class: 'in', type: 'password', autocomplete: 'off', spellcheck: 'false', maxlength: 512 });
    const forget = btn('trash-2', 'Forget', { title: 'Remove the saved token from this server' });
    forget.addEventListener('click', forgetToken);
    const change = btn('key-round', 'Change', { title: 'Enter a different token' });
    change.addEventListener('click', () => {
        editing = true;
        render();
        token.focus();
    });
    const cancel = btn('x', 'Cancel');
    cancel.addEventListener('click', () => {
        editing = false;
        token.value = '';
        render();
    });
    const setup = btn('download', 'Install dnconfig', {}, 'pri');
    setup.addEventListener('click', () => run('install-defaults'));
    const hero = el('div', { class: 'prow dn-hero' }, el('div', {}, el('b', { text: 'dnconfig is not installed on this host' }),
        el('small', { text: 'Installing applies Initial Configuration and the config-ubuntu repository. Enter a Gitea repository token first.' })), setup);
    const setupButtons = Object.entries(dnconfigSetupItems).map(([item, { label }]) => {
        const button = btn('play', label);
        button.addEventListener('click', () => run('setup', item));
        return button;
    });
    const setupBox = el('details', { class: 'card dn-box', hidden: true },
        el('summary', {}, lbl('settings-2', 'Setup items')),
        el('div', { class: 'prow dn-setup' }, ...setupButtons));
    const changedCount = el('span', { class: 'dn-pills' });
    const changedCard = el('div', { class: 'card', hidden: true },
        el('div', { class: 'sec' }, lbl('file-diff', 'Changes on this server'), changedCount), changed);
    const reposCard = el('div', { class: 'card', hidden: true },
        el('div', { class: 'sec' }, lbl('package', 'Repositories'), loadCatalog), filterRow, repos);
    root.classList.add('v-view');
    root.append(el('div', { class: 'page' },
        el('div', { class: 'card' },
            el('div', { class: 'sec' }, lbl('settings-2', 'dnconfig'), summary),
            tokenSaved, tokenRow, hero),
        status,
        changedCard,
        reposCard,
        setupBox,
        outputBox,
    ));

    let scope = Symbol();
    let detected = false;
    let checking = false;
    let busy = false;
    let repositories = [];
    let changes = new Map();
    let saved = '';
    let editing = false;

    // The host keeps only ciphertext; another device's copy, or a reset vault, simply fails to open and asks again.
    async function loadToken() {
        const request = scope;
        const previous = saved;
        try {
            const device = await deviceId();
            if (request !== scope) return;
            const { sealed } = await ctx.operate({ action: 'dnconfig.token-read', device }, { background: true });
            const value = sealed ? await openText(sealed) : '';
            if (request === scope && previous === saved) saved = value;
        } catch {
            // Enter the token again; a successful operation saves it.
        }
        if (request === scope) render();
    }

    async function saveToken(value, request) {
        const [sealed, device] = await Promise.all([sealText(value), deviceId()]);
        if (request !== scope || !ctx.isConnected()) return;
        await ctx.operate({ action: 'dnconfig.token-save', device, sealed }, { background: true });
        if (request !== scope) return;
        saved = value;
        editing = false;
        token.value = '';
    }

    async function forgetToken() {
        if (busy || !ctx.isConnected()) return;
        try {
            await ctx.operate({ action: 'dnconfig.token-forget', device: await deviceId() }, { label: 'Forget dnconfig token' });
            saved = '';
        } catch (error) {
            status.textContent = error.message ?? String(error);
        }
        render();
    }

    function actions() {
        if (root.hidden) return;
        if (!detected) return ctx.setPageActions([]);
        const refresh = ib('refresh-cw', 'Refresh dnconfig status', { disabled: busy });
        const pull = btn('download', 'Pull updates', { disabled: busy });
        const sync = btn('refresh-cw', 'Sync all', { disabled: busy || !changes.size });
        const add = btn('file-plus', 'Add files', { disabled: busy });
        const update = btn('package', 'Update dnconfig', { disabled: busy });
        refresh.addEventListener('click', () => run('status'));
        pull.addEventListener('click', () => run('pull'));
        sync.addEventListener('click', () => run('sync'));
        add.addEventListener('click', () => openPicker());
        update.addEventListener('click', () => run('self-update'));
        ctx.setPageActions([refresh, pull, sync, add, update]);
    }

    // A `git status -s` line: two status letters, a space, then the path relative to /.
    function fileRow(repository, line) {
        const path = plainPath(line);
        const plain = path !== null;
        const tools = plain ? [
            ['file-diff', 'Compare', () => compare(repository, path)],
            ['upload', 'Push to Gitea', () => run('add', repository, [path])],
            ['undo-2', 'Discard local changes', () => run('discard', repository, [path])],
        ].map(([name, title, onClick]) => {
            const button = btn(name, title.split(' ')[0], { disabled: busy, title, 'aria-label': `${title}: ${path}` });
            button.addEventListener('click', onClick);
            return button;
        }) : [];
        const [tone, label] = fileState(line.slice(0, 2));
        return el('div', { class: 'dn-file dn-changed' }, pill(tone, label),
            el('span', { class: 'mono grow', text: plain ? path : line.slice(3) }), el('div', { class: 'dn-tools' }, ...tools));
    }

    // Sync all = two-way; Push all = this server's changes win; Pull all = Gitea's files win.
    function repoTools(repository, files) {
        const paths = files.map(plainPath).filter(Boolean);
        return [
            ['refresh-cw', 'Sync all', `Commit and push every change in ${repository}, taking Gitea's changes`, () => run('sync', repository), false],
            ['upload', 'Push all', `Push every changed file in ${repository} to Gitea`, () => run('add', repository, paths), !paths.length],
            ['download', 'Pull all', `Discard this server's changes in ${repository} and take Gitea's files`, () => run('reset', repository, paths), false],
        ].map(([name, text, title, onClick, disabled]) => {
            const button = btn(name, text, { disabled: busy || disabled, title, 'aria-label': `${text}: ${repository}` });
            button.addEventListener('click', onClick);
            return button;
        });
    }

    async function compare(repository, path) {
        if (busy || !ctx.isConnected()) return;
        let data;
        try {
            data = await ctx.operate({ action: 'dnconfig.show', repository, paths: [path] }, { label: `Compare ${path}` });
        } catch (error) {
            status.textContent = error.message ?? String(error);
            return;
        }
        const body = el('div', { class: 'dn-diff' },
            el('div', { class: 'dn-diff-h' }, el('span', { text: `Gitea · ${repository}` }), el('span', { text: 'This server' })));
        ctx.ui.openSheet({
            title: path, subtitle: repository, icon: 'file-diff', size: 'xl', body,
            actions: [
                { label: 'Close' },
                { label: 'Discard local changes', icon: 'undo-2', danger: true, onClick: () => { run('discard', repository, [path]); } },
                { label: 'Push to Gitea', icon: 'upload', primary: true, onClick: () => { run('add', repository, [path]); } },
            ],
        });
        CodeMirror.MergeView(body, {
            origLeft: data.original, value: data.current, readOnly: true, revertButtons: false,
            lineNumbers: true, mode: ctx.editorMode(path), collapseIdentical: 3,
        });
    }

    function openPicker(initial = []) {
        if (busy || !ctx.isConnected()) return;
        const selected = new Set(initial);
        const list = el('div', { class: 'dn-pick' });
        const where = el('input', { class: 'in mono grow', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Folder' });
        const up = ib('arrow-up', 'Parent folder');
        const picked = el('div', { class: 'dn-picked' });
        const target = el('select', { class: 'in', 'aria-label': 'Repository' },
            ...[...changes.keys()].map((repository) => el('option', { value: repository, text: repository })),
            el('option', { value: '', text: 'New repository…' }));
        const name = el('input', { class: 'in', placeholder: 'config-myserver', spellcheck: 'false', autocomplete: 'off' });
        const nameField = el('label', { class: 'fld' }, el('span', { text: 'New repository name' }), name);
        const pickerToken = el('input', {
            class: 'in', type: 'password', autocomplete: 'off', spellcheck: 'false', maxlength: 512,
            placeholder: token.value.trim() || saved ? 'Leave blank to use the current token' : 'Enter a Gitea repository token',
        });
        const error = el('p', { class: 'error', role: 'alert' });
        const pickerScope = scope;
        const body = el('div', { class: 'form-col' },
            el('label', { class: 'fld' }, el('span', { text: 'Repository' }), target), nameField,
            el('form', { class: 'dn-where' }, up, where), list, picked,
            el('label', { class: 'fld' }, el('span', { text: 'Gitea repository token' }), pickerToken), error);
        const sheet = ctx.ui.openSheet({
            title: 'Add files to a repository', icon: 'file-plus', size: 'lg', body,
            actions: [{ label: 'Cancel' }, {
                label: 'Add and push', icon: 'upload', primary: true, onClick: () => {
                    const repository = target.value || (name.value.trim().startsWith('config-') ? '' : 'config-') + name.value.trim();
                    const entered = pickerToken.value.trim();
                    if (pickerScope !== scope) error.textContent = 'The active host changed. Reopen the file actions.';
                    else if (!selected.size) error.textContent = 'Select files or folders to add.';
                    else if (!dnconfigRepository.test(repository)) error.textContent = 'Enter a repository name such as config-myserver.';
                    else if (!entered && !token.value.trim() && !saved) {
                        error.textContent = 'Enter a Gitea repository token to add files or folders.';
                        pickerToken.focus();
                    } else {
                        run(target.value ? 'add' : 'new', repository, [...selected], entered);
                        return;
                    }
                    return false;
                },
            }],
        });
        const submit = sheet.element.querySelector('[data-sheet-action="1"]');
        const paint = () => {
            nameField.hidden = target.value !== '';
            submit.disabled = !selected.size;
            picked.replaceChildren(...[...selected].map((path) => {
                const remove = ib('x', `Remove ${path}`);
                remove.addEventListener('click', () => {
                    selected.delete(path);
                    const box = list.querySelector(`input[data-path="${CSS.escape(path)}"]`);
                    if (box) box.checked = false;
                    paint();
                });
                return el('div', { class: 'dn-file' }, el('span', { class: 'mono grow', text: path }), remove);
            }));
        };
        let request = 0;
        const browse = async (path) => {
            const current = ++request;
            list.setAttribute('aria-busy', 'true');
            try {
                const data = await ctx.operate({ action: 'files.tree', path }, { background: true });
                if (current !== request) return;
                where.value = data.path;
                up.disabled = data.path === '/';
                const entries = [...data.entries].sort((a, b) =>
                    (b.type === 'directory') - (a.type === 'directory') || a.name.localeCompare(b.name));
                list.replaceChildren(...entries.map((entry) => {
                    const path = childPath(data.path, entry.name);
                    const box = el('input', { type: 'checkbox', checked: selected.has(path), 'data-path': path });
                    box.addEventListener('change', () => {
                        if (box.checked) selected.add(path);
                        else selected.delete(path);
                        paint();
                    });
                    const folder = entry.type === 'directory';
                    const open = folder ? ib('chevron-right', `Open ${entry.name}`) : null;
                    open?.addEventListener('click', () => browse(path));
                    return el('div', { class: 'dn-file' },
                        el('label', { class: 'chk grow' }, box, icon(folder ? 'folder' : 'file'), el('span', { class: 'mono', text: entry.name })),
                        open);
                }));
                if (!entries.length) list.append(el('p', { class: 'dim', text: 'Empty folder.' }));
            } catch (error) {
                if (current === request) list.replaceChildren(el('p', { class: 'error', text: error.message ?? String(error) }));
            } finally {
                if (current === request) list.removeAttribute('aria-busy');
            }
        };
        target.addEventListener('change', paint);
        up.addEventListener('click', () => browse(parentPath(where.value)));
        where.form.addEventListener('submit', (event) => {
            event.preventDefault();
            browse(where.value.trim());
        });
        paint();
        browse(initial.length ? parentPath(initial[0]) : '/etc');
    }

    function render() {
        const row = (name, detail, action) => el('div', { class: 'prow' }, el('div', {}, name, detail), action);
        const total = [...changes.values()].reduce((sum, { files }) => sum + files.length, 0);
        const query = filter.value.trim().toLowerCase();
        const match = (repository) => repository.toLowerCase().includes(query);
        reposCard.hidden = !detected;
        changedCard.hidden = !detected || !changes.size;
        setupBox.hidden = !detected;
        hero.hidden = detected || checking;
        summary.replaceChildren(...(checking ? [pill('', 'Checking…')]
            : !detected ? [pill('warn', 'Not installed')]
                : [pill('ok', `${changes.size} installed`), pill(total ? 'warn' : 'ok', total ? `${total} changed` : 'In sync')]));
        setup.disabled = busy || checking;
        token.disabled = busy;
        token.placeholder = saved ? 'New Gitea repository token' : 'Gitea repository token (to pull, push, install or create)';
        const entering = !saved || editing;
        tokenRow.hidden = !entering;
        tokenSaved.hidden = entering;
        tokenRow.replaceChildren(el('label', { class: 'fld' }, el('span', { text: 'Gitea repository token (saved encrypted on this server; only this device can open it)' }), token), ...(saved ? [cancel] : []));
        tokenSaved.replaceChildren(el('div', {}, pill('ok', 'Token saved', 'check'), el('small', { text: 'Encrypted on this server; only this device can open it.' })), change, forget);
        for (const button of [forget, change, cancel, loadCatalog, ...setupButtons]) button.disabled = busy;
        changedCount.replaceChildren(...(total ? [pill('warn', `${total} file${total === 1 ? '' : 's'}`)] : []));
        changed.replaceChildren(...[...changes].filter(([, { files }]) => files.length).map(([repository, { files }]) => {
            return el('div', { class: 'dn-group' },
                el('div', { class: 'dn-file' }, el('b', { class: 'grow', text: repository }), pill('warn', String(files.length)), el('div', { class: 'dn-tools' }, ...repoTools(repository, files))),
                files.map((line) => fileRow(repository, line)));
        }));
        if (!changed.children.length) changed.append(empty('check', 'Every file matches its repository.'));
        const sub = (text, count) => el('div', { class: 'dn-sub' }, text, pill('', String(count)));
        const installedRows = [...changes].filter(([repository]) => match(repository)).map(([repository, { revision, files }]) => row(
            el('span', { class: 'mono', text: repository }),
            el('small', { text: revision ? `Revision ${revision}` : 'Revision unavailable' }),
            el('div', { class: 'dn-tools' }, pill(files.length ? 'warn' : 'ok', files.length ? `${files.length} changed` : 'Clean'),
                ...repoTools(repository, files))));
        const availableRows = repositories.filter((repo) => !changes.has(repo) && match(repo)).map((repository) => {
            const install = btn('plus', 'Install', { disabled: busy, 'aria-label': `Install ${repository}` });
            install.addEventListener('click', () => run('install', repository));
            return row(el('span', { class: 'mono', text: repository }), null, install);
        });
        repos.replaceChildren(sub('Installed', installedRows.length), ...installedRows);
        if (!installedRows.length) repos.append(empty('package', query ? 'No installed repository matches.' : 'No installed repositories.'));
        repos.append(sub('Available on Gitea', availableRows.length), ...availableRows);
        if (!repositories.length) repos.append(el('p', { class: 'prow dim', text: 'Load the list to see the repositories your token can read.' }));
        else if (!availableRows.length) repos.append(empty('check', query ? 'No available repository matches.' : 'All listed repositories are installed.'));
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

    async function run(action, selection, paths, pickerToken = '') {
        if (busy || checking || (action !== 'install-defaults' && !detected) || !ctx.isConnected()) return;
        const request = scope;
        const item = action === 'setup' ? selection : undefined;
        const repository = action === 'setup' ? undefined : selection;
        const typed = pickerToken || token.value.trim();
        const repositoryToken = typed || saved || undefined;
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
            add: [`Push ${paths?.length === 1 ? paths[0] : `${paths?.length} paths`} to ${repository}?`,
                'dnconfig commits only these paths, takes Gitea\'s changes, pushes and reloads affected services. Never add secrets.'],
            reset: [`Pull ${repository} from Gitea?`, `${paths?.length ? `This discards ${paths.length} changed file${paths.length === 1 ? '' : 's'} on this server, then takes` : 'dnconfig takes'} Gitea's files and reloads affected services.`],
            discard: [`Discard local changes to ${paths?.[0]}?`, 'The repository version replaces the file on this server and affected services reload.'],
            new: [`Create ${repository}?`, 'dnconfig creates a private Gitea repository from the selected paths, installs it here and pushes. The token needs write:repository and write:user.'],
        }[action];
        if (confirmation && !(await ctx.ui.confirmAction({ title: confirmation[0], message: confirmation[1] }))) return;
        if (request !== scope || busy || !ctx.isConnected()) return;

        busy = true;
        status.textContent = 'Running dnconfig…';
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
                        paths,
                        token: dnconfigAuthenticated.includes(action) ? repositoryToken : undefined,
                    },
                    { label: `dnconfig ${action}` },
                );
                if (request !== scope) return;
                if (typed && typed !== saved && dnconfigAuthenticated.includes(action)) {
                    // The token worked: keep it so the next visit does not ask.
                    await saveToken(typed, request).catch((error) => {
                        if (request === scope) status.textContent = `Token not saved: ${error.message ?? error}`;
                    });
                }
                if (request !== scope) return;
                if (action === 'list') {
                    repositories = [...new Set(result.output.split(/\r?\n/).filter((repo) => dnconfigRepository.test(repo)))];
                    if (!repositories.length) status.textContent = 'No available repositories found.';
                } else {
                    output.textContent = result.output.trim() || 'Command completed.';
                    // Started from the file manager or editor: this page is not on screen.
                    if (root.hidden) ctx.ui.toast(`dnconfig ${action} complete.`);
                    outputBox.hidden = false;
                    outputBox.open = true;
                    if (action !== 'install-defaults') {
                        const next = await readStatus();
                        if (request === scope) changes = next;
                    }
                }
            }
            if (request === scope && status.textContent === 'Running dnconfig…') status.textContent = '';
        } catch (error) {
            if (request === scope) status.textContent = error.message ?? String(error);
            if (request === scope && root.hidden) ctx.ui.toast(status.textContent);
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
    filter.addEventListener('input', render);

    return {
        canAdd: () => detected && !busy && !checking,
        /* "Add to config" from the file manager and editor: the picker with these paths ticked. */
        async addPaths(paths) {
            if (!detected || busy || checking || !ctx.isConnected()) return;
            const request = scope;
            if (!changes.size) {
                try {
                    const next = await readStatus();
                    if (request !== scope) return;
                    changes = next;
                } catch (error) {
                    ctx.ui.toast(error.message ?? String(error));
                    return;
                }
            }
            openPicker(paths);
        },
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
                    if (detected && !saved) loadToken();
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
            filter.value = '';
            editing = false;
            saved = '';
            repositories = [];
            changes = new Map();
            status.textContent = '';
            outputBox.hidden = true;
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
