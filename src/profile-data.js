/* Contract: deterministic profile merging and HTTPS sync origins. */

export const sort = (profiles) =>
    profiles.sort((a, b) => a.name.localeCompare(b.name));

export function merge(remote, pending) {
    const map = new Map(remote.map((profile) => [profile.id, profile]));
    for (const [id, profile] of Object.entries(pending)) {
        if (profile) map.set(id, profile);
        else map.delete(id);
    }
    return sort([...map.values()]);
}

export function syncOrigin(value) {
    const address = new URL(value);
    const local =
        address.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname);
    if (
        (!local && address.protocol !== 'https:') ||
        address.username ||
        address.password ||
        address.pathname !== '/' ||
        address.search ||
        address.hash
    ) {
        throw new Error('Enter the HTTPS origin of your sync server.');
    }
    return address.origin;
}
