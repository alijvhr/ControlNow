import test from 'node:test';
import assert from 'node:assert/strict';
import { sshHostOperation } from './ssh-host-operations.js';

const revision = 'a'.repeat(64);
test('SSH file reads preserve whitespace and return a revision', async () => {
    const command = async () => ({ output: `${revision}\nssh-ed25519 AAAA comment\n\n\x1e` });
    assert.deepEqual(await sshHostOperation(null, { action: 'ssh-host.keys-read', name: 'alice' }, command), {
        hash: revision, content: 'ssh-ed25519 AAAA comment\n\n',
    });
});

test('SSH writes use stdin, check revisions and validate sshd configuration', async () => {
    const calls = [];
    const command = async (...args) => { calls.push(args); return { output: '' }; };
    const text = 'Port 22\n# quote \' and $shell\n';
    await sshHostOperation(null, { action: 'ssh-host.config-write', hash: revision, content: text }, command);
    assert.equal(calls[0][3], text);
    assert.match(calls[0][1], /sshd -t -f/);
    assert.match(calls[0][1], /File changed since it was opened/);
    assert.ok(!calls[0][1].includes(text));
    await sshHostOperation(null, { action: 'ssh-host.keys-write', name: 'alice', hash: revision, content: text }, command);
    assert.equal(calls[1][3], text);
    assert.match(calls[1][1], /runuser/);
});

test('invalid SSH inputs are rejected before running host commands', async () => {
    const command = async () => { throw new Error('unexpected host command'); };
    for (const body of [
        { action: 'ssh-host.generate', name: 'alice;id', filename: 'id_ed25519' },
        { action: 'ssh-host.generate', name: 'alice', filename: '../id' },
        { action: 'ssh-host.keys-write', name: 'alice', hash: 'bad', content: '' },
        { action: 'ssh-host.config-write', hash: revision, content: '\0' },
    ]) await assert.rejects(sshHostOperation(null, body, command), { statusCode: 400 });
});

test('key generation supplies the passphrase over stdin and never overwrites an existing pair', async () => {
    await sshHostOperation(null, { action: 'ssh-host.generate', name: 'alice', filename: 'id_work', passphrase: 'test-only' },
        async (_, script, timeout, input) => {
            assert.match(script, /ssh-keygen -q -t ed25519/);
            assert.match(script, /ln -T/);
            assert.doesNotMatch(script, /test-only/);
            assert.equal(input, 'test-only\ntest-only\n');
        });
});
