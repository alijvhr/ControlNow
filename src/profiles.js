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

// Secrets kept elsewhere (dnconfig tokens on hosts) are sealed with this device's vault key: only this device opens them.
const base64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const bytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
export async function sealText(text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await vaultKey(), new TextEncoder().encode(text));
    return `${base64(iv)}.${base64(data)}`;
}
export async function openText(sealed) {
    const [iv, data] = sealed.split('.');
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(iv) }, await vaultKey(), bytes(data)));
}
let device;
export const deviceId = () => device ??= (async () => {
    const existing = await storage('readonly', (store) => store.get('device'));
    if (existing) return existing;
    const id = crypto.randomUUID();
    await storage('readwrite', (store) => store.put(id, 'device'));
    return id;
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
                sshKeys: settings.sshKeys,
                status,
                signedIn: !!syncSession,
            },
        }),
    );
};

async function read() {
    const record = await storage('readonly', (store) => store.get('profiles'));
    if (!record) return { profiles: [], pending: {}, sshKeys: [], pendingKeys: {}, server: '', token: '' };
    const data = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: record.iv },
        await vaultKey(),
        record.data,
    );
    return { sshKeys: [], pendingKeys: {}, ...JSON.parse(new TextDecoder().decode(data)) };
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
            const supportsKeys = Array.isArray(remote.sshKeys);
            const pending = Object.keys(settings.pending).length > 0;
            const pendingKeys = Object.keys(settings.pendingKeys).length > 0;
            if (!supportsKeys && (pendingKeys || settings.sshKeys.length)) {
                changed('Update ControlNow Server to sync SSH keys');
                return;
            }
            const profiles = merge(remote.profiles, settings.pending);
            const sshKeys = merge(remote.sshKeys ?? [], settings.pendingKeys);
            // Keep keys referenced by profile edits racing with a removal on another device.
            const usedKeys = new Set(profiles.map((profile) => profile.keyId));
            const keysById = new Map(sshKeys.map((key) => [key.id, key]));
            for (const candidate of [...(remote.sshKeys ?? []), ...settings.sshKeys]) {
                if (usedKeys.has(candidate.id) && !keysById.has(candidate.id)) keysById.set(candidate.id, candidate);
            }
            const keys = sort([...keysById.values()]);
            if (pending || pendingKeys) {
                try {
                    await request(server, token, 'profiles', 'PUT', {
                        profiles,
                        ...(supportsKeys && { sshKeys: keys }),
                        revision: remote.revision,
                    });
                } catch (error) {
                    if (error.status === 409 && attempt < 2) continue;
                    throw error;
                }
            }
            if (
                pending || pendingKeys ||
                JSON.stringify(settings.profiles) !== JSON.stringify(profiles) ||
                JSON.stringify(settings.sshKeys) !== JSON.stringify(keys)
            ) {
                settings.profiles = profiles;
                settings.pending = {};
                settings.sshKeys = keys;
                settings.pendingKeys = {};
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

function changeRecord(collection, queue, id, record, limit, label) {
    return queued(async () => {
        settings = await read();
        const current = settings[collection].find((item) => item.id === id);
        if (typeof record === 'function') record = record(current);
        if (record && !current && settings[collection].length >= limit) {
            throw new Error(`A vault supports up to ${limit} ${label}.`);
        }
        if (collection === 'sshKeys' && !record && settings.profiles.some((profile) => profile.keyId === id)) {
            throw new Error('Select a different credential on each server using this key before removing it.');
        }
        if (collection === 'profiles' && record?.keyId && !settings.sshKeys.some((key) => key.id === record.keyId)) {
            throw new Error('Select an available SSH key.');
        }
        settings[queue][id] = record;
        settings[collection] = merge(settings[collection], { [id]: record });
        await save();
        syncSession = settings.token
            ? { server: settings.server, token: settings.token }
            : null;
        changed(syncSession ? 'Sync pending' : undefined);
    }).then(() => {
        if (syncSession) refresh().catch(() => {});
    });
}

export const changeProfile = (id, profile) => changeRecord('profiles', 'pending', id, profile, 100, 'profiles');
export const changeSshKey = (id, sshKey) => changeRecord('sshKeys', 'pendingKeys', id, sshKey, 50, 'named SSH keys');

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
            settings.pendingKeys = Object.fromEntries(
                settings.sshKeys.map((sshKey) => [sshKey.id, sshKey]),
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
