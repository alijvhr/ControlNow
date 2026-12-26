/* Contract: manage the connected user's crontab plus the system cron files. */
import './cron.css';
import { validateEntry } from '../cron-operations.js';
import { el, empty, ib, makeTable, pill, tr } from './kit.js';

const columns = [
    { label: 'Schedule', w: 'minmax(140px, 0.6fr)', m: true },
    { label: 'Command', w: 'minmax(180px, 1.4fr)' },
    { label: 'State', w: '90px' },
    { label: '', w: '150px', m: true },
];
const messageOf = (error) => error?.message ?? String(error);
const field = (label, attrs) =>
    el('label', { class: 'fld' }, el('span', { text: label }), el('input', { class: 'in', autocomplete: 'off', spellcheck: 'false', ...attrs }));

export const mountCronView = (root, ctx) => {
    root.classList.add('v-view', 'v-cron');
    let generation = 0;
    const error = el('p', { class: 'v-err', role: 'alert', hidden: true });
    const mine = el('div', { class: 'card' });
    const system = el('div', { class: 'card cron-system', hidden: true });
    root.append(el('div', { class: 'page' }, error, mine, el('h3', { class: 'dim', text: 'System cron', hidden: true }), system));
    const systemTitle = system.previousElementSibling;
    const report = (text = '') => { error.textContent = text; error.hidden = !text; };

    // .msub repeats command and state on phones, where only the schedule and action columns show.
    const scheduleCell = (job, command) => el('div', { class: 'cron-schedule' }, el('b', { class: 'mono', text: job.schedule }), job.hint && el('small', { class: 'dim', text: job.hint }),
        el('div', { class: 'msub' }, el('span', { class: 'cron-command', text: command }), job.file && el('span', { class: 'cron-file', text: job.file }), job.enabled ? null : el('span', { text: 'Disabled' })));
    const commandCell = (text, file) => el('div', { class: 'cron-target' }, el('code', { class: 'cron-command', text }), file && el('small', { class: 'dim cron-file', text: file }));
    const statePill = (job) => pill(job.enabled ? 'ok' : '', job.enabled ? 'Enabled' : 'Disabled');
    const refOf = ({ file, index, raw }) => ({ file, index, raw });

    const act = async (body, done) => {
        const current = generation;
        report();
        try {
            await ctx.operate(body);
            if (current === generation) { if (done) ctx.ui.toast(done); await load(); }
        } catch (cause) {
            if (current === generation) report(messageOf(cause));
        }
    };

    const openForm = (job) => {
        const schedule = field('Schedule (5 fields or @daily)', { name: 'schedule', placeholder: '*/5 * * * *', value: job?.schedule ?? '' });
        const command = field('Command', { name: 'command', placeholder: '/usr/local/bin/task.sh', value: job?.command ?? '' });
        const user = job?.file && field('User', { name: 'user', value: job.user });
        const body = el('div', { class: 'form-col' }, schedule, user, command);
        const sheet = ctx.ui.openSheet({
            title: job ? 'Edit cron job' : 'Add cron job', subtitle: job?.file, icon: 'clock', size: 'sm', body,
            actions: [{ label: 'Cancel' }, { label: 'Save', primary: true, onClick: async () => {
                const entry = validateEntry({ schedule: schedule.querySelector('input').value, command: command.querySelector('input').value });
                await ctx.operate({ action: 'cron.save', ...entry, ...(job && refOf(job)), ...(user && { user: user.querySelector('input').value.trim() }) });
                ctx.ui.toast('Cron job saved.');
                load();
            } }],
        });
        body.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && event.target.matches('input')) {
                event.preventDefault();
                sheet.element.querySelector('[data-sheet-action="1"]').click();
            }
        });
        body.querySelector('input').focus();
    };

    const jobActions = (job) => {
        const toggle = ib(job.enabled ? 'ban' : 'check', job.enabled ? 'Disable' : 'Enable', { 'aria-label': `${job.enabled ? 'Disable' : 'Enable'} ${job.command}` });
        toggle.addEventListener('click', () => act({ action: 'cron.toggle', ...refOf(job) }));
        const edit = ib('pencil', 'Edit', { 'aria-label': `Edit ${job.command}` });
        edit.addEventListener('click', () => openForm(job));
        return [toggle, edit];
    };

    const render = (data) => {
        const rows = (jobs, cells) => {
            const table = makeTable(columns, 470);
            table.tl.append(...jobs.map(cells));
            return table.root;
        };
        mine.replaceChildren(data.items.length ? rows(data.items, (job) => {
            const run = ib('play', 'Run now', { 'aria-label': `Run ${job.command}` });
            // % is a newline in crontab syntax; \% is a literal percent.
            run.addEventListener('click', () => ctx.runInTerminal(job.command.replaceAll('\\%', '%')));
            const del = ib('trash-2', 'Delete', { 'aria-label': `Delete ${job.command}` }, 'dng');
            del.addEventListener('click', async () => {
                if (await ctx.ui.confirmAction({ title: 'Delete this cron job?', message: job.command, confirmLabel: 'Delete' })) act({ action: 'cron.delete', ...refOf(job) }, 'Cron job deleted.');
            });
            return tr([scheduleCell(job, job.command), commandCell(job.command), statePill(job),
                el('div', { class: 'cron-actions' }, run, jobActions(job), del)], columns);
        }) : empty('clock', 'No cron jobs'));
        systemTitle.hidden = system.hidden = !data.system.length;
        system.replaceChildren(...(data.system.length ? [rows(data.system, (job) => {
            const command = `${job.user}: ${job.command}`;
            return tr([scheduleCell(job, command), commandCell(command, job.file), statePill(job), el('div', { class: 'cron-actions' }, jobActions(job))], columns);
        })] : []));
    };

    const load = async () => {
        const current = generation;
        report();
        try {
            const data = await ctx.operate({ action: 'cron.list' });
            if (current === generation) render(data);
        } catch (cause) {
            if (current === generation) report(messageOf(cause));
        }
    };
    return {
        show: load,
        openAdd: () => openForm(),
        reset: () => {
            generation += 1;
            report();
            mine.replaceChildren();
            system.replaceChildren();
            systemTitle.hidden = system.hidden = true;
        },
    };
};
