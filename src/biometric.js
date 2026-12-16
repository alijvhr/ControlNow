/* Contract: optional biometric app lock (Android only). The choice is stored on this device; the lock shows on launch and after 30 s in the background. */
import { authenticate, checkStatus } from '@tauri-apps/plugin-biometric';

const key = 'controlnow.biometricLock';
const graceMs = 30_000;
const enabled = () => {
    try {
        return localStorage.getItem(key) === 'on';
    } catch {
        return false;
    }
};
const unlock = (reason) => authenticate(reason, { allowDeviceCredential: true });

export async function mountBiometricLock(toast) {
    const overlay = document.querySelector('[data-app-lock]');
    let locked = false;
    const attempt = async () => {
        try {
            await unlock('Unlock ControlNow');
            locked = false;
            overlay.close();
        } catch {
            // Stay locked; the Unlock button retries.
        }
    };
    const lock = () => {
        if (!enabled() || locked) return;
        locked = true;
        overlay.showModal();
        attempt();
    };
    overlay.addEventListener('cancel', (event) => event.preventDefault());
    if (enabled()) {
        locked = true;
        overlay.showModal();
    }
    let status;
    try {
        status = await checkStatus();
    } catch {
        // No biometric plugin on this platform: never leave the app locked.
        overlay.close();
        return;
    }
    const card = document.querySelector('[data-biometric]');
    const toggle = card.querySelector('[data-biometric-toggle]');
    const sync = () => {
        toggle.setAttribute('aria-checked', String(enabled()));
        toggle.disabled = !status.isAvailable && !enabled();
    };
    card.hidden = false;
    if (!status.isAvailable) card.querySelector('[data-biometric-status]').textContent = status.error || 'Set up a fingerprint or face unlock on this device first.';
    sync();
    toggle.addEventListener('click', async () => {
        const next = !enabled();
        try {
            await unlock(next ? 'Turn on the app lock' : 'Turn off the app lock');
            localStorage.setItem(key, next ? 'on' : 'off');
        } catch (error) {
            toast(String(error?.message ?? error));
        }
        sync();
    });
    overlay.querySelector('[data-app-unlock]').addEventListener('click', attempt);
    let hiddenAt = 0;
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) hiddenAt = Date.now();
        else if (Date.now() - hiddenAt > graceMs) lock();
    });
    if (locked) attempt();
}
