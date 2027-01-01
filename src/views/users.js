/* Contract: manage the connected host's Linux users, their shells, passwords, lock state and groups. */
import './users.css';
import { btn, el, empty, ib, makeTable, pill, tr } from './kit.js';

const columns = [
    { label: 'User', w: 'minmax(130px, 0.8fr)', m: true },
    { label: 'Groups', w: 'minmax(160px, 1.2fr)' },
    { label: 'Home and shell', w: 'minmax(160px, 1fr)' },
    { label: 'State', w: '150px' },
    { label: '', w: '48px', m: true },
];
const messageOf = (error) => error?.message ?? String(error);
const field = (label, attrs) =>
    el('label', { class: 'fld' }, el('span', { text: label }), el('input', { class: 'in', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', ...attrs }));
const check = (label, attrs = {}) => el('label', { class: 'chk' }, el('input', { type: 'checkbox', ...attrs }), label);
const value = (node) => node.querySelector('input').value;
const picker = (groups, selected = []) =>
    el('div', { class: 'fld' }, el('span', { text: 'Supplementary groups' }),
        el('div', { class: 'users-picker' }, groups.map((group) => check(group.name, { value: group.name, checked: selected.includes(group.name) }))));
const picked = (node) => [...node.querySelectorAll('input:checked')].map((input) => input.value);

export const mountUsersView = (root, ctx) => {
    root.classList.add('v-view', 'v-users');
    let generation = 0;
    let data = null;
    const error = el('p', { class: 'v-err', role: 'alert', hidden: true });
    const toggle = check('Show system users and groups (ID below 1000)', { 'data-users-system': true });
    toggle.classList.add('users-toggle');
    const list = el('div', { class: 'card' });
    const addGroup = btn('plus', 'Add group');
    const sshConfig = btn('settings-2', 'SSHD config');
    const groupList = el('div', { class: 'users-groups' });
    const groupCard = el('div', { class: 'card', hidden: true }, el('div', { class: 'sec' }, el('b', { text: 'Groups' }), addGroup), groupList);
    root.append(el('div', { class: 'page' }, error, el('div', { class: 'sec' }, toggle, sshConfig), list, groupCard));
    const report = (text = '') => { error.textContent = text; error.hidden = !text; };

    const load = async () => {
        const current = generation;
        report();
        try {
            const result = await ctx.operate({ action: 'users.list' });
            if (current !== generation) return;
            data = result;
            render();
        } catch (cause) {
            if (current === generation) report(messageOf(cause));
        }
    };

    // Throwing keeps the sheet open and toasts the message; a half-finished command still refreshes the list.
    const apply = async (body, done) => {
        const current = generation;
        try {
            await ctx.operate(body);
        } finally {
            if (current === generation) load();
        }
        ctx.ui.toast(done);
    };
    const act = (body, done) => apply(body, done).catch((cause) => report(messageOf(cause)));

    const openForm = ({ title, subtitle, fields, submit, label = 'Save', danger = false }) => {
        const body = el('div', { class: 'form-col' }, fields);
        const sheet = ctx.ui.openSheet({
            title, subtitle, icon: 'users', size: 'sm', body,
            actions: [{ label: 'Cancel' }, { label, danger, primary: true, onClick: submit }],
        });
        body.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && event.target.matches('input:not([type="checkbox"])')) {
                event.preventDefault();
                sheet.element.querySelector('[data-sheet-action="1"]').click();
            }
        });
        body.querySelector('input')?.focus();
    };

    const shellField = (current) => {
        const node = field('Shell', { placeholder: 'Host default', value: current ?? '', list: 'users-shells' });
        node.append(el('datalist', { id: 'users-shells' }, (data?.shells ?? []).map((shell) => el('option', { value: shell }))));
        return node;
    };
    const passwordField = (label) => field(label, { type: 'password', autocomplete: 'new-password' });

    const openAdd = () => {
        const name = field('User name', { name: 'username' });
        const password = passwordField('Password (optional)');
        const home = field('Home directory (optional)', { placeholder: '/home/name' });
        const shell = shellField();
        const createHome = check('Create home directory', { checked: true });
        const groups = picker(data?.groups ?? []);
        openForm({
            title: 'Add user',
            fields: [name, password, shell, home, createHome, groups],
            submit: () => apply({
                action: 'users.add', name: value(name).trim(), password: value(password), home: value(home).trim(), shell: value(shell).trim(),
                createHome: createHome.querySelector('input').checked, groups: picked(groups),
            }, 'User added.'),
        });
    };

    const changePassword = (user) => {
        const password = passwordField('New password');
        const again = passwordField('Repeat password');
        openForm({
            title: 'Change password', subtitle: user.name, fields: [password, again],
            submit: () => {
                if (value(password) !== value(again)) throw new Error('The passwords do not match.');
                return apply({ action: 'users.password', name: user.name, password: value(password) }, 'Password changed.');
            },
        });
    };

    const changeShell = (user) => {
        const shell = shellField(user.shell);
        openForm({
            title: 'Change shell', subtitle: user.name, fields: [shell],
            submit: () => apply({ action: 'users.shell', name: user.name, shell: value(shell).trim() }, 'Shell changed.'),
        });
    };

    const editGroups = (user) => {
        const groups = picker(data.groups.filter((group) => group.name !== user.group), user.groups);
        openForm({
            title: 'Edit groups', subtitle: user.name, fields: [groups],
            submit: () => {
                const next = picked(groups);
                return apply({
                    action: 'users.groups', name: user.name,
                    add: next.filter((group) => !user.groups.includes(group)),
                    remove: user.groups.filter((group) => !next.includes(group)),
                }, 'Groups updated.');
            },
        });
    };

    const remove = (user) => {
        const home = check(`Also remove the home directory (${user.home}) and mail spool`);
        openForm({
            title: `Remove user ${user.name}?`, label: 'Remove', danger: true, fields: [el('p', { text: 'The account is deleted from this server.' }), home],
            submit: () => apply({ action: 'users.delete', name: user.name, removeHome: home.querySelector('input').checked }, 'User removed.'),
        });
    };

    const lock = async (user) => {
        if (user.locked) act({ action: 'users.lock', name: user.name, locked: false }, 'Password unlocked.');
        else if (await ctx.ui.confirmAction({ title: `Lock ${user.name}?`, message: 'Password login is disabled. SSH keys keep working.', confirmLabel: 'Lock' }))
            act({ action: 'users.lock', name: user.name, locked: true }, 'Password locked.');
    };

    const editSshFile = async (action, title, subtitle, name) => {
        try {
            const result = await ctx.operate({ action: `ssh-host.${action}-read`, name });
            const editor = el('textarea', { class: 'in users-ssh-editor', spellcheck: 'false', 'aria-label': title });
            editor.value = result.content;
            ctx.ui.openSheet({
                title, subtitle, icon: 'key-round', size: 'sm', body: editor,
                actions: [{ label: 'Cancel' }, { label: 'Save', primary: true, onClick: async () => {
                    await ctx.operate({ action: `ssh-host.${action}-write`, name, hash: result.hash, content: editor.value });
                    ctx.ui.toast(action === 'config' ? 'Configuration saved. Reload sshd to apply it.' : 'Authorized keys saved.');
                } }],
            });
        } catch (cause) { report(messageOf(cause)); }
    };

    const generateKey = (user) => {
        const passphrase = passwordField('Key passphrase (optional)');
        const filename = field('Key filename in ~/.ssh', { value: 'id_ed25519' });
        openForm({
            title: 'Generate SSH key', subtitle: user.name,
            fields: [el('p', { text: 'Creates an Ed25519 key pair on the host. Leave the passphrase blank to create an unencrypted private key. Existing files are never overwritten.' }), filename, passphrase],
            label: 'Generate',
            submit: () => apply({ action: 'ssh-host.generate', name: user.name, filename: value(filename).trim(), passphrase: value(passphrase) }, 'SSH key generated on the host.'),
        });
    };

    const menu = (user) => ctx.ui.openMenu({
        title: user.name, icon: 'users', items: [
            { label: 'Authorized keys', icon: 'key-round', onSelect: () => editSshFile('keys', 'Authorized keys', user.name, user.name) },
            { label: 'Generate SSH key', icon: 'key-round', onSelect: () => generateKey(user) },
            { label: 'Change password', icon: 'key-round', onSelect: () => changePassword(user) },
            { label: 'Change shell', icon: 'square-terminal', onSelect: () => changeShell(user) },
            { label: 'Edit groups', icon: 'users', onSelect: () => editGroups(user) },
            { label: user.locked ? 'Unlock password' : 'Lock password', icon: user.locked ? 'lock-open' : 'lock', onSelect: () => lock(user) },
            user.name !== 'root' && 'separator',
            user.name !== 'root' && { label: 'Remove user', icon: 'trash-2', danger: true, onSelect: () => remove(user) },
        ].filter(Boolean),
    });

    const row = (user) => {
        const more = ib('ellipsis-vertical', 'Actions', { 'aria-label': `Actions for ${user.name}` });
        more.addEventListener('click', () => menu(user));
        const groups = [user.group, ...user.groups].join(', ');
        return tr([
            el('div', { class: 'users-cell' }, el('b', { class: 'mono', text: user.name }), el('small', { class: 'dim', text: `uid ${user.uid}, gid ${user.gid}` }),
                // .msub repeats the hidden columns on phones.
                el('div', { class: 'msub' }, el('span', { text: groups }), el('span', { text: `${user.home} · ${user.shell}` }), user.locked && el('span', { text: 'Locked' }), user.system && el('span', { text: 'System' }))),
            el('div', { class: 'users-cell', text: groups }),
            el('div', { class: 'users-cell' }, el('span', { text: user.home }), el('small', { class: 'dim mono', text: user.shell })),
            el('div', { class: 'users-state' }, user.locked === null ? pill('', 'Unknown') : pill(user.locked ? 'warn' : 'ok', user.locked ? 'Locked' : 'Unlocked'), user.system && pill('', 'System')),
            more,
        ], columns);
    };

    const groupChip = (group) => {
        const del = ib('x', `Remove group ${group.name}`);
        del.addEventListener('click', async () => {
            if (await ctx.ui.confirmAction({ title: `Remove group ${group.name}?`, message: group.members.length ? `Members: ${group.members.join(', ')}` : 'The group has no supplementary members.', confirmLabel: 'Remove' }))
                act({ action: 'users.group-delete', group: group.name }, 'Group removed.');
        });
        return el('span', { class: 'chip', title: `gid ${group.gid}` }, group.name, group.name !== 'root' && del);
    };

    const render = () => {
        if (!data) return;
        const all = toggle.querySelector('input').checked;
        const users = data.users.filter((user) => all || !user.system);
        if (users.length) {
            const table = makeTable(columns, 620);
            table.tl.append(...users.map(row));
            list.replaceChildren(table.root);
        } else list.replaceChildren(empty('users', 'No users'));
        groupCard.hidden = false;
        const groups = data.groups.filter((group) => all || group.gid >= 1000);
        groupList.replaceChildren(...(groups.length ? groups.map(groupChip) : [el('span', { class: 'dim', text: 'No groups' })]));
    };

    toggle.addEventListener('change', render);
    sshConfig.addEventListener('click', () => editSshFile('config', 'SSHD configuration', 'Validated before saving. Reload sshd to apply changes.'));
    addGroup.addEventListener('click', () => {
        const name = field('Group name', { name: 'group' });
        openForm({ title: 'Add group', fields: [name], submit: () => apply({ action: 'users.group-add', group: value(name).trim() }, 'Group added.') });
    });

    return {
        show: load,
        openAdd,
        reset: () => {
            generation += 1;
            data = null;
            report();
            list.replaceChildren();
            groupList.replaceChildren();
            groupCard.hidden = true;
        },
    };
};
