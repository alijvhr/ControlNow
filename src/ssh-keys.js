/* Contract: manage named private keys through the same encrypted vault as server profiles. */
import { trackActivity } from './activity.js';
import { changeSshKey } from './profiles.js';
import { btn, el } from './views/kit.js';
import * as ui from './ui.js';

const privateKey = /^-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----\r?\n[\s\S]+\r?\n-----END \1-----$/;

export function resolveSshKey(profile, sshKeys) {
    if (!profile?.keyId) return profile;
    const key = sshKeys.find(({ id }) => id === profile.keyId);
    return key
        ? { ...profile, secret: key.secret, passphrase: key.passphrase }
        : { ...profile, missingKey: true };
}

export function mountSshKeys(list, dialog) {
    const form = dialog.querySelector('form');
    const error = dialog.querySelector('[data-ssh-key-error]');
    let editingId;
    let saving = false;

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
    dialog.addEventListener('click', (event) => {
        if (!saving && event.target.closest('[data-close-ssh-key]')) dialog.close();
    });
    dialog.addEventListener('cancel', (event) => {
        if (saving) event.preventDefault();
    });
    dialog.addEventListener('close', () => form.reset());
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
            if (!name || /[\x00-\x1f\x7f]/.test(name) || (secret && !privateKey.test(secret))) {
                throw new Error('Enter a key name and a private key in OpenSSH or PEM format.');
            }
            await trackActivity('Save SSH key', () => changeSshKey(id, (current) => {
                const credential = secret || current?.secret;
                if (!credential) throw new Error('Enter the SSH private key.');
                const phrase = clearPassphrase ? '' : passphrase || (!secret && current?.passphrase);
                return { id, name, secret: credential, ...(phrase && { passphrase: phrase }) };
            }));
            dialog.close();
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
            const edit = btn('pencil', 'Edit');
            const discard = btn('trash-2', 'Remove', { disabled: count > 0 });
            edit.setAttribute('aria-label', `Edit SSH key ${key.name}`);
            discard.setAttribute('aria-label', `Remove SSH key ${key.name}`);
            edit.addEventListener('click', () => open(key));
            discard.addEventListener('click', () => remove(key));
            return el('div', { class: 'prow' },
                el('div', { class: 'ssh-key-name' }, key.name, el('small', { text: count === 1 ? 'Used by 1 server' : `Used by ${count} servers` })),
                el('div', { class: 'ra' }, edit, discard),
            );
        }));
    };
}
