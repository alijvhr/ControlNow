/* Contract: list the ci webhook hook files, edit them, enable/disable /etc/webhook.d files, add one, restart webhook. */
import { ciHookName } from '../ci-operations.js';
import { btn, el, empty, ib, makeTable, pill, tr } from './kit.js';

const columns = [
    { label: 'Hook file', w: 'minmax(180px, 1fr)', m: true },
    { label: 'Hooks', w: 'minmax(160px, 1.2fr)' },
    { label: 'State', w: '100px' },
    { label: '', w: '96px', m: true },
];
const messageOf = (error) => error?.message ?? String(error);

export const mountCiView = (root, ctx) => {
    root.classList.add('v-view');
    let generation = 0;
    let available = false;
    const error = el('p', { class: 'v-err', role: 'alert', hidden: true });
    const summary = el('div', { class: 'dn-pills' });
    const list = el('div', { class: 'card' });
    root.append(el('div', { class: 'page' }, el('div', { class: 'card' },
        el('div', { class: 'sec' }, el('b', { text: 'Webhook service' }), summary),
        el('p', { class: 'prow dim', text: 'Hooks in /etc/webhook.conf come from config-ci. One file per project goes in /etc/webhook.d; a disabled file ends in .json.disabled. Restart webhook after editing a file.' })),
    error, list));
    const report = (text = '') => { error.textContent = text; error.hidden = !text; };

    const act = async (body, label) => {
        const current = generation;
        report();
        try {
            await ctx.operate(body, { label });
            if (current === generation) { ctx.ui.toast(`${label} complete.`); await load(); }
        } catch (cause) {
            if (current === generation) report(messageOf(cause));
        }
    };

    const render = ({ service, files }) => {
        summary.replaceChildren(pill(service === 'active' ? 'ok' : 'bad', `webhook ${service}`),
            pill('', `${files.reduce((sum, file) => sum + (file.enabled ? file.hooks.length : 0), 0)} active hooks`));
        if (!files.length) return list.replaceChildren(empty('webhook', 'No hook files found.'));
        const { root: table, tl } = makeTable(columns, 470);
        tl.append(...files.map((file) => {
            const ids = file.error ?? (file.hooks.map((hook) => `/hooks/${hook.id}`).join('  ') || 'No hooks');
            const edit = ib('pencil', 'Edit', { 'aria-label': `Edit ${file.path}` });
            edit.addEventListener('click', () => ctx.openFile(file.path, edit));
            const toggle = file.main ? null : ib(file.enabled ? 'circle-pause' : 'circle-play', file.enabled ? 'Disable' : 'Enable',
                { 'aria-label': `${file.enabled ? 'Disable' : 'Enable'} ${file.name}` });
            toggle?.addEventListener('click', () => act({ action: file.enabled ? 'ci.disable' : 'ci.enable', name: file.name },
                `${file.enabled ? 'Disable' : 'Enable'} ${file.name}`));
            const state = file.main ? 'config-ci' : file.enabled ? 'Enabled' : 'Disabled';
            return tr([
                el('div', null, el('div', { class: 't1 mono', text: file.main ? file.path : file.name }),
                    el('div', { class: 'msub' }, pill(file.enabled ? 'ok' : '', state), el('span', { class: 'mono', text: ids }))),
                el('span', { class: `t2 mono${file.error ? ' error' : ''}`, text: ids }),
                pill(file.error ? 'bad' : file.enabled ? 'ok' : '', file.error ? 'Invalid' : state),
                el('div', { class: 'cron-actions' }, toggle, edit),
            ], columns);
        }));
        list.replaceChildren(table);
    };

    const load = async () => {
        const current = generation;
        report();
        try {
            const data = await ctx.operate({ action: 'ci.list' });
            if (current === generation) render(data);
        } catch (cause) {
            if (current === generation) report(messageOf(cause));
        }
    };

    const openAdd = () => {
        const input = el('input', { class: 'in', name: 'name', placeholder: 'my-app', autocomplete: 'off', spellcheck: 'false' });
        const body = el('div', { class: 'form-col' },
            el('label', { class: 'fld' }, el('span', { text: 'Service name (/opt/services/<name>)' }), input),
            el('small', { class: 'dim', text: 'Creates /etc/webhook.d/<name>.json with a /hooks/<name> hook that runs ci <name>. Edit it afterwards for other commands.' }));
        ctx.ui.openSheet({
            title: 'New webhook', icon: 'webhook', size: 'sm', body,
            actions: [{ label: 'Cancel' }, { label: 'Create', primary: true, onClick: async () => {
                const name = input.value.trim();
                if (!ciHookName.test(name)) throw new Error('Use a lowercase service name such as my-app.');
                await ctx.operate({ action: 'ci.create', name }, { label: `Create webhook ${name}` });
                ctx.ui.toast(`Created /hooks/${name}.`);
                load();
            } }],
        });
        input.focus();
    };

    const actions = () => {
        if (root.hidden) return;
        const refresh = ib('refresh-cw', 'Refresh');
        const restart = btn('rotate-cw', 'Restart webhook');
        const add = btn('plus', 'New webhook', {}, 'pri');
        refresh.addEventListener('click', load);
        restart.addEventListener('click', () => act({ action: 'ci.restart' }, 'Restart webhook'));
        add.addEventListener('click', openAdd);
        ctx.setPageActions([refresh, restart, add]);
    };

    return {
        /* Resolves true when ci and webhook are installed on the connected host. */
        async detect() {
            if (available || !ctx.isConnected()) return available;
            const current = generation;
            try {
                const result = await ctx.operate({ action: 'ci.probe' }, { background: true });
                if (current === generation) available = result.available;
            } catch {
                // The next inventory refresh retries.
            }
            return available;
        },
        show() {
            actions();
            load();
        },
        reset() {
            generation += 1;
            available = false;
            report();
            summary.replaceChildren();
            list.replaceChildren();
        },
    };
};
