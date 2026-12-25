import assert from 'node:assert/strict';
import test from 'node:test';
import { canReconnect, nextAttempt, reconnectDelay } from './reconnect.js';

test('connection failures are retried and refused logins are not', () => {
    for (const message of [null, 'SSH connection timed out.', 'The terminal connection timed out.',
        'SSH connection failed. (Connection refused (os error 111))', 'Close an existing terminal before opening another.', 'Failed to fetch'])
        assert.equal(canReconnect(message), true, String(message));
    for (const message of ['The SSH target rejected the credential.', 'The SSH target rejected the local SSH keys.',
        'No usable local SSH key was found. Load a key into your SSH agent or add a private key to this profile.',
        'The SSH host key differs from the trusted fingerprint. Verify the new key before updating the server profile.',
        'The private key or passphrase is invalid.', 'Sign in to ControlNow again.'])
        assert.equal(canReconnect(message), false, message);
});

test('the retry delay grows to a cap and restarts only after a stable connection', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 60].map(reconnectDelay), [1, 2, 4, 8, 16, 30, 30]);
    assert.equal(nextAttempt(), 1);
    assert.equal(nextAttempt(4, 500), 5);
    assert.equal(nextAttempt(4, 60000), 1);
});
