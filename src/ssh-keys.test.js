import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readPrivateKeyFile } from './ssh-key-file.js';

test('reads a private key file and rejects invalid or oversized input', async () => {
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nexample\n-----END OPENSSH PRIVATE KEY-----';
    assert.equal(await readPrivateKeyFile(new Blob([`\n${key}\n`])), key);
    await assert.rejects(readPrivateKeyFile(new Blob(['not a key'])), /OpenSSH or PEM/);
    await assert.rejects(readPrivateKeyFile(new Blob(['x'.repeat(65537)])), /64 KB/);
});
