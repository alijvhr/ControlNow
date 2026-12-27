/* Contract: optional app lock (password, PIN, biometric or passkey). The choice is stored on this device; the lock shows on launch and after 30 s in the background. */
import { authenticate, checkStatus } from '@tauri-apps/plugin-biometric';
import { createSecret, fromBase64, readLock, toBase64, validSecret, verifySecret, writeLock } from './app-lock-core.js';

const graceMs = 30_000;
const typed = (method) => method === 'password' || method === 'pin';
const random = (length) => crypto.getRandomValues(new Uint8Array(length));
const message = (error) => String(error?.message ?? error);
const biometricPrompt = (reason) => authenticate(reason, { allowDeviceCredential: true });

async function createPasskey() {
    const credential = await navigator.credentials.create({
        publicKey: {
            challenge: random(32),
            rp: { id: location.hostname, name: 'ControlNow' },
            user: { id: random(16), name: 'ControlNow app lock', displayName: 'ControlNow app lock' },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
            authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
        },
    });
    return { method: 'passkey', credentialId: toBase64(credential.rawId) };
}

// shortcut: the assertion signature is not verified (local UI lock only); verify it server-side before it guards anything else.
const usePasskey = (config) => navigator.credentials.get({
    publicKey: {
        challenge: random(32),
        rpId: location.hostname,
        allowCredentials: [{ type: 'public-key', id: fromBase64(config.credentialId) }],
        userVerification: 'required',
    },
});

export async function mountAppLock(toast) {
    const overlay = document.querySelector('[data-app-lock]');
    const unlockForm = overlay.querySelector('form');
    const input = unlockForm.querySelector('input');
    const button = unlockForm.querySelector('[data-app-unlock]');
    const cancel = unlockForm.querySelector('[data-app-unlock-cancel]');
    const error = unlockForm.querySelector('.error');
    const card = document.querySelector('[data-app-lock-settings]');
    const select = card.querySelector('select');
    const setup = card.querySelector('form');
    const [secret, repeat] = setup.querySelectorAll('input');
    const setupError = setup.querySelector('.error');
    let config = readLock(localStorage);
    let biometric; // undefined while unknown, null without the plugin
    let locked = false;
    let waiting = null; // resolver of a pending "confirm with the current method"
    let busy = false;

    // A missing biometric plugin must never leave the app locked.
    const active = () => config.method !== 'off' && !(config.method === 'biometric' && biometric === null);
    const finish = (passed) => {
        locked = false;
        const resolve = waiting;
        waiting = null;
        input.value = '';
        overlay.close();
        resolve?.(passed);
    };
    const attempt = async () => {
        if (busy) return;
        busy = true;
        button.disabled = true;
        error.textContent = '';
        try {
            if (typed(config.method)) {
                if (await verifySecret(config, input.value)) finish(true);
                else {
                    // Slow down guessing by hand.
                    await new Promise((resolve) => setTimeout(resolve, 1000));
                    error.textContent = config.method === 'pin' ? 'Wrong PIN' : 'Wrong password';
                    input.value = '';
                }
            } else {
                if (config.method === 'biometric') await biometricPrompt('Unlock ControlNow');
                else await usePasskey(config);
                finish(true);
            }
        } catch (failure) {
            // Stay locked; the Unlock button retries.
            error.textContent = message(failure);
        }
        busy = false;
        button.disabled = false;
        if (overlay.open && !input.hidden) input.focus();
    };
    const show = () => {
        overlay.querySelector('h1').textContent = locked ? 'ControlNow is locked' : 'Confirm it is you';
        input.hidden = !typed(config.method);
        input.value = '';
        input.inputMode = config.method === 'pin' ? 'numeric' : 'text';
        input.setAttribute('aria-label', config.method === 'pin' ? 'PIN' : 'Password');
        cancel.hidden = locked;
        error.textContent = '';
        if (!overlay.open) overlay.showModal();
        if (!input.hidden) input.focus();
    };
    const lock = () => {
        if (locked || !active()) return;
        locked = true;
        waiting?.(false);
        waiting = null;
        show();
        if (!typed(config.method)) attempt();
    };
    const confirmCurrent = () => {
        if (!active()) return Promise.resolve(true);
        return new Promise((resolve) => {
            waiting = resolve;
            show();
            if (!typed(config.method)) attempt();
        });
    };

    overlay.addEventListener('cancel', (event) => event.preventDefault());
    // Browsers may force-close a dialog on a repeated Escape.
    overlay.addEventListener('close', () => {
        if ((locked || waiting) && !overlay.open) overlay.showModal();
    });
    unlockForm.addEventListener('submit', (event) => {
        event.preventDefault();
        attempt();
    });
    cancel.addEventListener('click', () => finish(false));
    let hiddenAt = 0;
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) hiddenAt = Date.now();
        else if (Date.now() - hiddenAt > graceMs) lock();
    });
    if (active()) {
        locked = true;
        show();
    }

    const [status, passkeys] = await Promise.all([
        checkStatus().catch(() => null),
        Promise.resolve(window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable()).catch(() => false),
    ]);
    biometric = status;
    if (locked && !active()) finish(true);
    else if (locked && !typed(config.method)) attempt();

    const offered = { password: !!crypto.subtle, pin: !!crypto.subtle, biometric: !!status?.isAvailable, passkey: !!passkeys };
    const sync = () => {
        for (const option of select.options) {
            option.hidden = option.disabled = option.value !== 'off' && option.value !== config.method && !offered[option.value];
        }
        select.value = config.method;
        setup.hidden = true;
        setup.reset();
        setupError.textContent = '';
    };
    const save = (next) => {
        writeLock(localStorage, next);
        config = next;
        sync();
    };
    select.addEventListener('change', async () => {
        const next = select.value;
        if (next === config.method) return sync();
        select.disabled = true;
        try {
            if (!await confirmCurrent()) sync();
            else if (next === 'off') save({ method: 'off' });
            else if (next === 'biometric') {
                await biometricPrompt('Turn on the app lock');
                save({ method: 'biometric' });
            } else {
                sync();
                select.value = next;
                const label = next === 'pin' ? 'PIN (4–12 digits)' : 'Password (8 characters or more)';
                for (const field of [secret, repeat]) {
                    field.closest('label').hidden = !typed(next);
                    field.required = typed(next);
                    field.inputMode = next === 'pin' ? 'numeric' : 'text';
                }
                secret.previousElementSibling.textContent = label;
                setup.hidden = false;
                if (typed(next)) secret.focus();
            }
        } catch (failure) {
            toast(message(failure));
            sync();
        }
        select.disabled = false;
    });
    setup.addEventListener('submit', async (event) => {
        event.preventDefault();
        const method = select.value;
        const submit = setup.querySelector('[type="submit"]');
        setupError.textContent = '';
        if (typed(method) && !validSecret(method, secret.value)) {
            setupError.textContent = method === 'pin' ? 'Use 4 to 12 digits.' : 'Use at least 8 characters.';
            return;
        }
        if (typed(method) && secret.value !== repeat.value) {
            setupError.textContent = 'The two entries do not match.';
            return;
        }
        submit.disabled = true;
        try {
            save(typed(method) ? await createSecret(method, secret.value) : await createPasskey());
            toast('App lock turned on');
        } catch (failure) {
            setupError.textContent = message(failure);
        }
        submit.disabled = false;
    });
    setup.querySelector('[data-app-lock-setup-cancel]').addEventListener('click', sync);
    sync();
    card.hidden = false;
}
