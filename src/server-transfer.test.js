import assert from 'node:assert/strict';
import test from 'node:test';
import { exportServers, planImport, readServers } from './server-transfer.js';

const key = { id: crypto.randomUUID(), name: 'Deploy', secret: 'PRIVATE '.repeat(20_000), passphrase: 'p' };
const unused = { id: crypto.randomUUID(), name: 'Unused', secret: 'x' };
const profile = {
    id: crypto.randomUUID(), name: 'Web', host: 'example.com', port: 22, username: 'root',
    auth: 'key', secret: '', fingerprint: '', persistent: true, keyId: key.id,
};
const password = 'correct horse';

test('round trip keeps servers and only the keys they use', async () => {
    const file = await exportServers([profile], [key, unused], password);
    assert.ok(!file.includes('example.com') && !file.includes('PRIVATE'));
    assert.deepEqual(await readServers(file, password), { profiles: [profile], sshKeys: [key] });
});

test('wrong password and foreign files are rejected', async () => {
    const file = await exportServers([profile], [key], password);
    await assert.rejects(readServers(file, 'wrong password'), /Wrong password/);
    await assert.rejects(readServers('not json', password), /not a valid/);
    await assert.rejects(readServers(JSON.stringify({ ...JSON.parse(file), iterations: 1 }), password), /not a valid/);
});

test('bad shapes are rejected', async () => {
    for (const bad of [{ port: '22' }, { auth: 'none' }, { host: '' }, { id: '__proto__' }]) {
        const file = await exportServers([{ ...profile, ...bad }], [key], password);
        await assert.rejects(readServers(file, password), /not a valid/, JSON.stringify(bad));
    }
    const duplicate = await exportServers([profile, profile], [key], password);
    await assert.rejects(readServers(duplicate, password), /not a valid/);
});

test('existing ids are never overwritten', () => {
    const plan = planImport({ profiles: [profile], sshKeys: [key] }, [profile], [key]);
    assert.notEqual(plan.profiles[0].id, profile.id);
    assert.notEqual(plan.sshKeys[0].id, key.id);
    assert.equal(plan.profiles[0].keyId, plan.sshKeys[0].id);
    assert.equal(planImport({ profiles: [profile], sshKeys: [key] }, [], []).profiles[0].id, profile.id);
    assert.throws(() => planImport({ profiles: [profile], sshKeys: [] }, Array(100).fill(unused), []), /up to 100/);
});
