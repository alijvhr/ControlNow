import test from 'node:test';
import assert from 'node:assert/strict';
import { createSecret, readLock, validSecret, verifySecret } from './app-lock-core.js';

const storage = (entries = {}) => {
    const map = new Map(Object.entries(entries));
    return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
};

test('a secret verifies only against its own value and is not stored in clear', async () => {
    const config = await createSecret('password', 'correct horse');
    assert.equal(await verifySecret(config, 'correct horse'), true);
    assert.equal(await verifySecret(config, 'correct horsf'), false);
    assert.equal(JSON.stringify(config).includes('correct'), false);
    assert.notEqual((await createSecret('password', 'correct horse')).hash, config.hash);
});

test('password and PIN rules', () => {
    assert.equal(validSecret('password', '1234567'), false);
    assert.equal(validSecret('password', '12345678'), true);
    for (const pin of ['123', '1234567890123', '12a4']) assert.equal(validSecret('pin', pin), false);
    assert.equal(validSecret('pin', '1234'), true);
});

test('the old biometric setting migrates once', () => {
    const store = storage({ 'controlnow.biometricLock': 'on' });
    assert.deepEqual(readLock(store), { method: 'biometric' });
    assert.equal(store.getItem('controlnow.biometricLock'), null);
    assert.deepEqual(readLock(store), { method: 'biometric' });
    assert.deepEqual(readLock(storage({ 'controlnow.appLock': '{broken' })), { method: 'off' });
});
