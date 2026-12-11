/* Contract: local encrypted profiles are usable without an account. Sync replays local profile changes when enabled. */

import { merge, sort, syncOrigin } from './profile-data.js';

let opened;
let key;

async function storage(mode, callback) {
    opened ??= new Promise((resolve, reject) => {
        const request = indexedDB.open('controlnow', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('vault');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    const database = await opened;
    return new Promise((resolve, reject) => {
        const transaction = database.transaction('vault', mode);
        const request = callback(transaction.objectStore('vault'));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(transaction.error);
    });
}

const vaultKey = () => key ??= (async () => {
    const existing = await storage('readonly', (store) => store.get('key'));
    if (existing) return existing;
    const candidate = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
    );
    await storage('readwrite', (store) => {
        const request = store.get('key');
        request.onsuccess = () => {
            if (!request.result) store.add(candidate, 'key');
        };
        return request;
    });
    return await storage('readonly', (store) => store.get('key'));
})();

let settings;
let syncSession;
let serial = Promise.resolve();
let refreshing;
const broadcast =
    typeof BroadcastChannel === 'function'
        ? new BroadcastChannel('controlnow-vault')
        : null;
export const events = new EventTarget();

function queued(callback) {
    const task = serial.then(() => {
        if (navigator.locks)
            return navigator.locks.request('controlnow-vault', callback);
        return callback();
    });
    serial = task.catch(() => {});
    return task;
}

const changed = (status = syncSession ? 'Synced' : 'Local only') => {
    events.dispatchEvent(
        new CustomEvent('change', {
            detail: {
                profiles: settings.profiles,
                status,
                signedIn: !!syncSession,
            },
        }),
    );
};

async function read() {
    const record = await storage('readonly', (store) => store.get('profiles'));
    if (!record) return { profiles: [], pending: {}, server: '', token: '' };
    const data = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: record.iv },
        await vaultKey(),
        record.data,
    );
    return JSON.parse(new TextDecoder().decode(data));
}

async function save() {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        await vaultKey(),
        new TextEncoder().encode(JSON.stringify(settings)),
    );
    await storage('readwrite', (store) => store.put({ iv, data }, 'profiles'));
    broadcast?.postMessage('updated');
}

async function request(server, token, path, method = 'GET', body) {
    const response = await fetch(server + '/api/' + path, {
        method,
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
            ...(token && { Authorization: 'Bearer ' + token }),
            ...(body && { 'Content-Type': 'application/json' }),
        },
        ...(body && { body: JSON.stringify(body) }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(result.error || 'Vault sync failed.');
        error.status = response.status;
        throw error;
    }
    return result;
}

async function sync() {
    if (!syncSession) return changed();
    const { server, token } = syncSession;
    try {
        for (let attempt = 0; attempt < 3; attempt++) {
            const remote = await request(server, token, 'profiles');
            const pending = Object.keys(settings.pending).length > 0;
            const profiles = pending
                ? merge(remote.profiles, settings.pending)
                : sort(remote.profiles);
            if (pending) {
                try {
                    await request(server, token, 'profiles', 'PUT', {
                        profiles,
                        revision: remote.revision,
                    });
                } catch (error) {
                    if (error.status === 409 && attempt < 2) continue;
                    throw error;
                }
            }
            if (
                pending ||
                JSON.stringify(settings.profiles) !== JSON.stringify(profiles)
            ) {
                settings.profiles = profiles;
                settings.pending = {};
                await save();
            }
            return changed();
        }
    } catch (error) {
        if (error.status === 401) {
            syncSession = null;
            settings.token = '';
            await save();
            changed('Sign in to sync');
        } else {
            changed('Sync paused');
        }
        throw error;
    }
}

export function refresh() {
    refreshing ??= queued(async () => {
        settings = await read();
        syncSession = settings.token
            ? { server: settings.server, token: settings.token }
            : null;
        await sync();
    }).finally(() => {
        refreshing = null;
    });
    return refreshing;
}

export function initialize() {
    return queued(async () => {
        settings = await read();
        syncSession = settings.token
            ? { server: settings.server, token: settings.token }
            : null;
        changed(syncSession ? 'Connecting' : undefined);
        return settings.server;
    });
}

export function changeProfile(id, profile) {
    return queued(async () => {
        settings = await read();
        const current = settings.profiles.find((item) => item.id === id);
        if (typeof profile === 'function') profile = profile(current);
        if (
            profile &&
            !current &&
            settings.profiles.length >= 100
        ) {
            throw new Error('A vault supports up to 100 profiles.');
        }
        settings.pending[id] = profile;
        settings.profiles = merge(settings.profiles, { [id]: profile });
        await save();
        syncSession = settings.token
            ? { server: settings.server, token: settings.token }
            : null;
        changed(syncSession ? 'Sync pending' : undefined);
    }).then(() => {
        if (syncSession) refresh().catch(() => {});
    });
}

export function signIn(url, password) {
    const server = syncOrigin(url);
    return queued(async () => {
        const { token } = await request(server, '', 'login', 'POST', {
            password,
        });
        settings = await read();
        if (settings.server && settings.server !== server) {
            settings.pending = Object.fromEntries(
                settings.profiles.map((profile) => [profile.id, profile]),
            );
        }
        syncSession = { server, token };
        settings.server = server;
        settings.token = token;
        await save();
        await sync();
    });
}

export function signOut() {
    return queued(async () => {
        settings = await read();
        const { server, token } = settings;
        syncSession = null;
        settings.token = '';
        await save();
        changed();
        if (token) request(server, token, 'logout', 'POST').catch(() => {});
    });
}

broadcast?.addEventListener('message', () => {
    queued(async () => {
        settings = await read();
        syncSession = settings.token
            ? { server: settings.server, token: settings.token }
            : null;
        changed(syncSession ? 'Sync enabled' : undefined);
    }).catch(() => {});
});
