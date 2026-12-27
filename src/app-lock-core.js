/* Contract: app lock storage and secret hashing; no DOM or Tauri imports so node:test can load it. */
const key = 'controlnow.appLock';
const oldKey = 'controlnow.biometricLock';
const iterations = 310_000;
const methods = ['password', 'pin', 'biometric', 'passkey'];

export const toBase64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
export const fromBase64 = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

export const validSecret = (method, value) => (method === 'pin' ? /^\d{4,12}$/.test(value) : value.length >= 8);

async function derive(value, salt) {
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(value), 'PBKDF2', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, 256));
}

export async function createSecret(method, value) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    return { method, salt: toBase64(salt), hash: toBase64(await derive(value, salt)) };
}

export async function verifySecret(config, value) {
    const actual = await derive(value, fromBase64(config.salt));
    const expected = fromBase64(config.hash);
    let difference = actual.length ^ expected.length;
    actual.forEach((byte, index) => { difference |= byte ^ expected[index]; });
    return difference === 0;
}

export function writeLock(storage, config) {
    storage.setItem(key, JSON.stringify(config));
}

export function readLock(storage) {
    try {
        const config = JSON.parse(storage.getItem(key));
        if (methods.includes(config?.method)) return config;
        if (!config && storage.getItem(oldKey) === 'on') {
            const migrated = { method: 'biometric' };
            writeLock(storage, migrated);
            storage.removeItem(oldKey);
            return migrated;
        }
    } catch {
        // Unreadable storage or value: treat as off.
    }
    return { method: 'off' };
}
