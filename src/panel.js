/* Contract: same-origin authenticated access to the single-host Linux panel. */
import { resetActivity, trackActivity } from './activity.js';

export const panelMode = document.querySelector('meta[name="controlnow-mode"]')?.content === 'panel';
const sessionEvents = new EventTarget();

export async function panelRequest(path, body, options) {
    const response = await fetch(`/api/panel${path}`, {
        ...(body !== undefined && {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        }),
        ...options,
    });
    if (!response.ok) {
        if (response.status === 404 && /^\/terminal\/[^/]+\/container\/start$/.test(path)) {
            throw new Error('Update ControlNow Server to open container terminals.');
        }
        if (response.status === 404 && path === '/tmux') {
            throw new Error('Update ControlNow Server to use tmux tabs.');
        }
        if (response.status === 401 && /^\/(operate|tmux|terminal\/|files\/)/.test(path)) {
            sessionEvents.dispatchEvent(new Event('expired'));
        }
        const { error } = await response.json().catch(() => ({}));
        throw new Error(error || `Panel request failed (${response.status}).`);
    }
    if (path === '/files/preview') return response.arrayBuffer();
    if (path.endsWith('/start')) return response;
    return response.json();
}

export function panelUpload(path, file, onProgress) {
    return new Promise((resolve, reject) => {
        const request = new XMLHttpRequest();
        request.open('POST', `/api/panel/files/upload?${new URLSearchParams({ path })}`);
        request.responseType = 'json';
        request.setRequestHeader('Content-Type', 'application/octet-stream');
        request.upload.addEventListener('progress', (event) => onProgress?.(event.loaded, file.size));
        request.addEventListener('load', () => {
            if (request.status === 401) sessionEvents.dispatchEvent(new Event('expired'));
            if (request.status >= 200 && request.status < 300) resolve(request.response);
            else reject(new Error(request.response?.error || `Upload failed (${request.status}).`));
        });
        request.addEventListener('error', () => reject(new Error('Could not upload the file.')));
        request.send(file);
    });
}

export function panelTerminal(cols, rows, receive, { vmName, containerId, tmuxId }) {
    const path = `/terminal/${crypto.randomUUID()}`;
    const controller = new AbortController();
    const start = async () => {
        const targetPath = containerId ? '/container' : tmuxId ? '/tmux' : '';
        const response = await panelRequest(path + targetPath + '/start', { cols, rows, vmName, containerId, tmuxId }, { signal: controller.signal });
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let remaining = '';
        let closed = false;
        // The server sends a heartbeat every 15 seconds. Ticks pause with a suspended page, so waking up is not a timeout.
        let silent = 0;
        const watchdog = setInterval(() => {
            silent += 1;
            if (silent > 4) reader.cancel().catch(() => {});
        }, 15000);
        try {
            while (!controller.signal.aborted) {
                const { done, value } = await reader.read();
                if (done) break;
                silent = 0;
                const lines = (remaining + value).split('\n');
                remaining = lines.pop();
                for (const line of lines) {
                    if (!line) continue;
                    const event = JSON.parse(line);
                    if (event.kind === 'closed') closed = true;
                    receive(event);
                }
            }
        } catch (error) {
            if (!controller.signal.aborted) receive({ kind: 'error', message: error.message });
        } finally {
            clearInterval(watchdog);
            reader.releaseLock();
            if (!closed && !controller.signal.aborted) receive({ kind: 'closed', lost: true });
            controller.abort();
        }
    };
    return {
        start: () => {
            start().catch((error) => {
                if (controller.signal.aborted) return;
                receive({ kind: 'error', message: error.message });
                receive({ kind: 'closed' });
            });
        },
        send: (input) => panelRequest(`${path}/input`, input, { signal: controller.signal }),
        close: async () => controller.abort(),
    };
}

const decode = (value) => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (unit) => unit.charCodeAt(0));
const encode = (value) => value && btoa(String.fromCharCode(...new Uint8Array(value)))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decodeDescriptors = (entries) => entries.map((entry) => ({ ...entry, id: decode(entry.id) }));
const assertPasskey = async (options) => {
    const credential = await navigator.credentials.get({ publicKey: {
        ...options,
        challenge: decode(options.challenge),
        allowCredentials: decodeDescriptors(options.allowCredentials),
    } });
    const { response } = credential;
    return {
        id: credential.id,
        clientDataJSON: encode(response.clientDataJSON),
        authenticatorData: encode(response.authenticatorData),
        signature: encode(response.signature),
        userHandle: encode(response.userHandle),
    };
};
const beginPasskeyEnrollment = async () => {
    const options = await panelRequest('/passkey/enroll-options', {});
    const credential = await navigator.credentials.create({ publicKey: {
        ...options,
        challenge: decode(options.challenge),
        user: { ...options.user, id: decode(options.user.id) },
        excludeCredentials: decodeDescriptors(options.excludeCredentials),
    } });
    const { response } = credential;
    return panelRequest('/passkey/enroll-key', {
        id: credential.id,
        clientDataJSON: encode(response.clientDataJSON),
        authenticatorData: encode(response.getAuthenticatorData()),
        publicKey: encode(response.getPublicKey()),
        publicKeyAlgorithm: response.getPublicKeyAlgorithm(),
    });
};

export function mountPanel(onSession) {
    const form = document.querySelector('[data-panel-login]');
    const access = document.querySelector('[data-panel-access]');
    const loginScreen = form.closest('[data-panel-sign-in]');
    const app = document.querySelector('[data-app]');
    const password = form.elements.password;
    const passkey = form.querySelector('[data-panel-passkey]');
    const add = access.querySelector('[data-panel-enroll]');
    const clear = access.querySelector('[data-panel-clear]');
    const canUsePasskeys = Boolean(window.PublicKeyCredential);
    let session;
    let enrollment;
    const resetEnrollment = () => {
        enrollment = null;
        add.textContent = 'Add passkey';
    };

    function show(info) {
        const signedIn = Boolean(info.profile);
        if (session?.profile && !signedIn) resetActivity();
        session = info;
        loginScreen.hidden = signedIn;
        app.hidden = !signedIn;
        passkey.hidden = !canUsePasskeys || !info.passkeys;
        add.hidden = !canUsePasskeys || !info.canEnroll;
        clear.hidden = !info.canEnroll || !info.passkeys;
        access.querySelector('[data-panel-count]').textContent = `${info.passkeys} registered`;
        onSession(info.profile);
        if (!signedIn) {
            resetEnrollment();
            password.focus();
        }
    }
    async function action(section, label, callback) {
        const message = section.querySelector('[role="status"]');
        if (section.getAttribute('aria-busy') === 'true') return;
        const buttons = [...section.querySelectorAll('button')];
        section.setAttribute('aria-busy', 'true');
        buttons.forEach((button) => { button.disabled = true; });
        message.textContent = '';
        try {
            show(await trackActivity(label, callback));
        } catch (error) {
            message.textContent = error.message;
        } finally {
            buttons.forEach((button) => { button.disabled = false; });
            section.removeAttribute('aria-busy');
        }
    }
    form.addEventListener('submit', (event) => {
        event.preventDefault();
        action(form, 'Sign in to panel', async () => {
            const value = password.value;
            password.value = '';
            return panelRequest('/login', { password: value });
        });
    });
    passkey.addEventListener('click', () => action(form, 'Sign in with passkey', async () =>
        panelRequest('/passkey/login', await assertPasskey(await panelRequest('/passkey/login-options', {}))),
    ));
    add.addEventListener('click', () => action(access, 'Register passkey', async () => {
        if (!enrollment) {
            enrollment = await beginPasskeyEnrollment();
            add.textContent = 'Confirm passkey';
            return session;
        }
        const proof = enrollment;
        resetEnrollment();
        return panelRequest('/passkey/enroll-proof', await assertPasskey(proof));
    }));
    clear.addEventListener('click', () => {
        if (window.confirm('Remove all registered passkeys for this panel?')) {
            resetEnrollment();
            action(access, 'Remove passkeys', () => panelRequest('/passkey/clear', {}));
        }
    });
    access.querySelector('[data-panel-logout]').addEventListener('click', () => action(access, 'Sign out of panel', async () => {
        await panelRequest('/logout', {});
        return { profile: null, passkeys: session.passkeys };
    }));
    sessionEvents.addEventListener('expired', () => {
        if (session?.profile) {
            show({ profile: null, passkeys: session.passkeys });
            form.querySelector('[role="status"]').textContent = 'Your session expired. Sign in again.';
        }
    });
    action(form, 'Check panel session', () => panelRequest('/session'));
}
