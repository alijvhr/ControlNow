/* Contract: manage named private keys through the same encrypted vault as server profiles. */
import { trackActivity } from './activity.js';
import { changeSshKey } from './profiles.js';
import { btn, el } from './views/kit.js';
import * as ui from './ui.js';
import { icon } from './icons.js';
import { isPrivateKey, readPrivateKeyFile } from './ssh-key-file.js';

export { resolveSshKey } from '@alijvhr/ssh-vault';

export function mountSshKeys(list, dialog, { onSaved = () => {} } = {}) {
    const form = dialog.querySelector('form');
    const error = dialog.querySelector('[data-ssh-key-error]');
    let editingId;
    let saving = false;
    let fileRead = 0;

    const open = (key) => {
        form.reset();
        editingId = key?.id;
        form.elements.name.value = key?.name ?? '';
        form.elements.privateKey.required = !key;
        dialog.querySelector('[data-ssh-key-title]').textContent = key ? 'Edit SSH key' : 'Add SSH key';
        dialog.querySelector('[data-key-keep]').hidden = !key;
        dialog.querySelector('[data-key-clear]').hidden = !key?.passphrase;
        error.textContent = '';
        dialog.showModal();
    };

    document.querySelector('[data-add-ssh-key]').addEventListener('click', () => open());
    document.querySelector('[data-add-profile-ssh-key]').addEventListener('click', () => open());
    dialog.querySelector('[data-ssh-key-file]').addEventListener('change', async (event) => {
        const file = event.target.files[0];
        const read = ++fileRead;
        if (!file) return;
        error.textContent = '';
        const submit = form.querySelector('[type=submit]');
        submit.disabled = true;
        try {
            const secret = await readPrivateKeyFile(file);
            if (read === fileRead && dialog.open) form.elements.privateKey.value = secret;
        } catch (failure) {
            if (read === fileRead && dialog.open) error.textContent = failure.message;
        } finally {
            if (read === fileRead) submit.disabled = false;
            event.target.value = '';
        }
    });
    dialog.addEventListener('click', (event) => {
        if (!saving && event.target.closest('[data-close-ssh-key]')) dialog.close();
    });
    dialog.addEventListener('cancel', (event) => {
        if (saving) event.preventDefault();
    });
    dialog.addEventListener('close', () => {
        fileRead++;
        form.reset();
        form.querySelector('[type=submit]').disabled = false;
    });
    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (saving) return;
        const button = event.submitter;
        const name = form.elements.name.value.trim();
        const secret = form.elements.privateKey.value.trim();
        const passphrase = form.elements.passphrase.value;
        const clearPassphrase = form.elements.clearPassphrase.checked;
        const id = editingId ?? crypto.randomUUID();
        saving = true;
        button.disabled = true;
        error.textContent = '';
        try {
            if (!name || /[\x00-\x1f\x7f]/.test(name) || (secret && !isPrivateKey(secret))) {
                throw new Error('Enter a key name and a private key in OpenSSH or PEM format.');
            }
            await trackActivity('Save SSH key', () => changeSshKey(id, (current) => {
                const credential = secret || current?.secret;
                if (!credential) throw new Error('Enter the SSH private key.');
                const phrase = clearPassphrase ? '' : passphrase || (!secret && current?.passphrase);
                return { id, name, secret: credential, ...(phrase && { passphrase: phrase }) };
            }));
            dialog.close();
            onSaved(id);
            ui.toast('SSH key saved.');
        } catch (failure) {
            error.textContent = failure.message;
        } finally {
            saving = false;
            button.disabled = false;
        }
    });

    async function remove({ id, name }) {
        if (!(await ui.confirmAction({ title: `Remove ${name}?`, confirmLabel: 'Remove', danger: true }))) return;
        try {
            await trackActivity('Remove SSH key', () => changeSshKey(id, null));
            ui.toast('SSH key removed.');
        } catch (failure) {
            ui.toast(failure.message);
        }
    }

    return (keys, profiles) => {
        if (!keys.length) {
            list.replaceChildren(el('div', { class: 'prow' }, el('div', { text: 'No saved SSH keys.' })));
            return;
        }
        list.replaceChildren(...keys.map((key) => {
            const count = profiles.filter(({ keyId }) => keyId === key.id).length;
            const usage = count === 1 ? 'Used by 1 server' : `Used by ${count} servers`;
            const edit = btn('pencil', 'Edit');
            const discard = btn('trash-2', 'Remove', { disabled: count > 0 });
            edit.setAttribute('aria-label', `Edit SSH key ${key.name}`);
            discard.setAttribute('aria-label', `Remove SSH key ${key.name}`);
            edit.addEventListener('click', () => open(key));
            discard.addEventListener('click', () => remove(key));
            return el('div', { class: 'prow' },
                icon('key-round'),
                el('div', { class: 'ssh-key-name' }, key.name, el('small', { text: `${key.sync ? 'Vault' : 'Local'} · ${usage}` })),
                el('div', { class: 'ra' }, edit, discard),
            );
        }));
    };
}
