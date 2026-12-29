/* Contract: the Settings "Servers" card: export saved servers to an encrypted file ([data-server-export]) and
   import one ([data-server-import] + [data-server-import-file]). `read()` returns { profiles, sshKeys }. */
import { trackActivity } from './activity.js';
import { writeClipboardText } from './clipboard.js';
import { changeProfile, changeSshKey } from './profiles.js';
import { exportServers, planImport, readServers } from './server-transfer.js';
import * as ui from './ui.js';
import { el } from './views/kit.js';

const passwordField = (label, autocomplete) => {
    const input = el('input', { class: 'in', type: 'password', maxlength: '1024', autocomplete });
    return { input, node: el('label', { class: 'fld' }, el('span', { text: label }), input) };
};

const passwordSheet = ({ title, subtitle, icon, label, fields, submit }) => {
    const error = el('p', { class: 'error', role: 'alert' });
    const body = el('div', { class: 'form-col' }, ...fields.map(({ node }) => node), error);
    const sheet = ui.openSheet({
        title,
        subtitle,
        icon,
        size: 'sm',
        body,
        actions: [{ label: 'Cancel' }, {
            label,
            primary: true,
            onClick: async () => {
                error.textContent = '';
                try {
                    await submit();
                } catch (failure) {
                    error.textContent = failure.message;
                    return false;
                }
            },
        }],
    });
    body.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || !event.target.matches('input')) return;
        event.preventDefault();
        sheet.element.querySelector('[data-sheet-action="1"]').click();
    });
    fields[0].input.focus();
};

const save = (text, native) => {
    const name = `controlnow-servers-${new Date().toISOString().slice(0, 10)}.json`;
    // Native webviews ignore blob downloads, so the app offers Copy (as the firewall rules export does).
    if (native) {
        ui.openSheet({
            title: 'Export servers',
            subtitle: `Save this text as ${name}`,
            icon: 'download',
            body: el('pre', { class: 'lines', text }),
            actions: [{ label: 'Copy', icon: 'copy', primary: true, onClick: () => writeClipboardText(text).then(() => ui.toast('Copied.')) }],
        });
        return;
    }
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const link = el('a', { href: url, download: name, hidden: true });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    ui.toast('Servers exported.');
};

export function mountServerTransfer(read, { native }) {
    const openExport = () => {
        if (!read().profiles.length) return ui.toast('No saved servers to export.');
        const password = passwordField('File password (at least 8 characters)', 'new-password');
        const repeat = passwordField('Repeat to confirm', 'new-password');
        passwordSheet({
            title: 'Export servers',
            subtitle: 'The file holds passwords and private keys. It cannot be opened without this password.',
            icon: 'download',
            label: 'Export',
            fields: [password, repeat],
            submit: async () => {
                if (password.input.value.length < 8) throw new Error('Use at least 8 characters.');
                if (password.input.value !== repeat.input.value) throw new Error('The passwords do not match.');
                const { profiles, sshKeys } = read();
                save(await exportServers(profiles, sshKeys, password.input.value), native);
            },
        });
    };

    /* `file` is a picked File; without one (the app, whose export is copied text) the sheet takes pasted text. */
    const openImport = (file) => {
        const password = passwordField('File password', 'off');
        const pasted = el('textarea', { class: 'in mono', rows: '6', spellcheck: 'false', 'aria-label': 'Exported text' });
        const paste = { input: pasted, node: el('label', { class: 'fld' }, el('span', { text: 'Paste the exported text' }), pasted) };
        passwordSheet({
            title: 'Import servers',
            subtitle: file?.name,
            icon: 'upload',
            label: 'Import',
            fields: file ? [password] : [paste, password],
            submit: async () => {
                const size = file?.size ?? pasted.value.length;
                if (size > 2 * 1024 * 1024) throw new Error('The file exceeds 2 MiB.');
                const bundle = await readServers(file ? await file.text() : pasted.value.trim(), password.input.value);
                const { profiles, sshKeys } = read();
                const plan = planImport(bundle, profiles, sshKeys);
                let count = 0;
                await trackActivity('Import servers', async () => {
                    try {
                        for (const key of plan.sshKeys) await changeSshKey(key.id, key);
                        for (const profile of plan.profiles) {
                            await changeProfile(profile.id, profile);
                            count++;
                        }
                    } catch (failure) {
                        throw new Error(`Imported ${count} of ${plan.profiles.length} servers. ${failure.message}`);
                    }
                });
                ui.toast(`${count} ${count === 1 ? 'server' : 'servers'} imported.`);
            },
        });
    };

    document.addEventListener('click', (event) => {
        if (event.target.closest('[data-server-export]')) openExport();
        if (event.target.closest('[data-server-import]')) {
            if (native) openImport();
            else document.querySelector('[data-server-import-file]').click();
        }
    });
    document.addEventListener('change', (event) => {
        if (!event.target.matches('[data-server-import-file]')) return;
        const [file] = event.target.files;
        event.target.value = '';
        if (file) openImport(file);
    });
}
