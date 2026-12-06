import assert from 'node:assert/strict';
import { test } from 'node:test';
import { merge, syncOrigin } from './profile-data.js';

test('offline changes preserve profiles edited independently on another device', () => {
    const existing = { id: 'first', name: 'First' };
    const deleted = { id: 'old', name: 'Old' };
    const local = { id: 'local', name: 'Local' };
    const remote = { id: 'remote', name: 'Remote' };
    assert.deepEqual(merge([existing, remote, deleted], { old: null, local }), [
        existing,
        local,
        remote,
    ]);
});

test('sync credentials only go to a plain HTTPS origin or a loopback development server', () => {
    assert.equal(
        syncOrigin('https://vault.example.test/'),
        'https://vault.example.test',
    );
    assert.equal(syncOrigin('http://127.0.0.1:4410'), 'http://127.0.0.1:4410');
    for (const url of [
        'http://example.test',
        'https://example.test/path',
        'https://user@example.test',
        'https://example.test/?q=1',
    ]) {
        assert.throws(() => syncOrigin(url));
    }
});
