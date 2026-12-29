/* Contract: password-encrypted export file of saved servers and the named SSH keys they use
   (versioned JSON envelope, PBKDF2-SHA256 + AES-GCM). Pure: no DOM, no vault access. */

const format = 'controlnow-servers';
const iterations = 310_000;
// Accepted range on import: the floor keeps files strong, the ceiling stops a crafted file from freezing the app.
const minIterations = 210_000;
const maxIterations = 2_000_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const encode = (bytes) => btoa(Array.from(new Uint8Array(bytes), (byte) => String.fromCharCode(byte)).join(''));
const decode = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const derive = async (password, salt, rounds) => crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds },
    await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
);

export const exportServers = async (profiles, sshKeys, password) => {
    const used = new Set(profiles.map(({ keyId }) => keyId));
    const keys = sshKeys.filter(({ id }) => used.has(id));
    const known = new Set(keys.map(({ id }) => id));
    // A reference to a key that no longer exists is dropped, so the file stays importable.
    const servers = profiles.map(({ keyId, ...profile }) => (known.has(keyId) ? { ...profile, keyId } : profile));
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        await derive(password, salt, iterations),
        new TextEncoder().encode(JSON.stringify({ profiles: servers, sshKeys: keys })),
    );
    return JSON.stringify({ format, version: 1, iterations, salt: encode(salt), iv: encode(iv), data: encode(data) });
};

const invalid = () => new Error('This is not a valid ControlNow servers file.');
const require = (condition) => { if (!condition) throw invalid(); };
const isText = (value) => typeof value === 'string' && !!value && !/[\x00-\x1f\x7f]/.test(value);
const isOptional = (value) => value === undefined || typeof value === 'string';
const unique = (items) => new Set(items.map(({ id }) => id)).size === items.length;

const readKey = (key) => {
    require(key && uuid.test(key.id) && isText(key.name) && typeof key.secret === 'string' && key.secret && isOptional(key.passphrase));
    const { id, name, secret, passphrase } = key;
    return { id, name, secret, ...(passphrase && { passphrase }) };
};

const readProfile = (profile, keyIds) => {
    require(profile && uuid.test(profile.id) && isText(profile.name) && isText(profile.host) && isText(profile.username));
    const { id, name, host, port, username, auth, secret = '', fingerprint = '', passphrase, persistent, keyId } = profile;
    require(Number.isInteger(port) && port >= 1 && port <= 65535 && ['password', 'key'].includes(auth));
    require(typeof secret === 'string' && typeof fingerprint === 'string' && isOptional(passphrase));
    require(!fingerprint || /^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint));
    require(!keyId || keyIds.has(keyId));
    return {
        id, name, host, port, username, auth, secret, fingerprint, persistent: !!persistent,
        ...(passphrase && { passphrase }),
        ...(keyId && { keyId }),
    };
};

export const readServers = async (text, password) => {
    let envelope;
    let salt;
    let iv;
    let data;
    try {
        envelope = JSON.parse(text);
        [salt, iv, data] = [envelope.salt, envelope.iv, envelope.data].map(decode);
    } catch {
        throw invalid();
    }
    require(envelope.format === format && envelope.version === 1);
    require(Number.isInteger(envelope.iterations) && envelope.iterations >= minIterations && envelope.iterations <= maxIterations);
    let plain;
    try {
        plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await derive(password, salt, envelope.iterations), data);
    } catch {
        throw new Error('Wrong password, or the file is damaged.');
    }
    let bundle;
    try {
        bundle = JSON.parse(new TextDecoder().decode(plain));
    } catch {
        throw invalid();
    }
    require(Array.isArray(bundle?.profiles) && Array.isArray(bundle.sshKeys));
    const sshKeys = bundle.sshKeys.map(readKey);
    const keyIds = new Set(sshKeys.map(({ id }) => id));
    const profiles = bundle.profiles.map((profile) => readProfile(profile, keyIds));
    require(unique(profiles) && unique(sshKeys));
    return { profiles, sshKeys };
};

/* Records to save next to the existing ones: an id already taken gets a fresh one, so nothing is overwritten. */
export const planImport = (bundle, profiles, sshKeys) => {
    // The vault's own limits, checked up front so an import is never left half done.
    if (profiles.length + bundle.profiles.length > 100) throw new Error('A vault supports up to 100 profiles.');
    if (sshKeys.length + bundle.sshKeys.length > 50) throw new Error('A vault supports up to 50 named SSH keys.');
    const freshId = (taken) => {
        const ids = new Set(taken.map(({ id }) => id));
        return ({ id }) => (ids.has(id) ? crypto.randomUUID() : id);
    };
    const keyId = freshId(sshKeys);
    const keyIds = new Map(bundle.sshKeys.map((key) => [key.id, keyId(key)]));
    const profileId = freshId(profiles);
    return {
        sshKeys: bundle.sshKeys.map((key) => ({ ...key, id: keyIds.get(key.id) })),
        profiles: bundle.profiles.map((profile) => ({
            ...profile,
            id: profileId(profile),
            ...(profile.keyId && { keyId: keyIds.get(profile.keyId) }),
        })),
    };
};
