import assert from 'node:assert/strict';
import test from 'node:test';
import { parseUsers, usersOperation } from './users-operations.js';

const recorder = () => {
    const calls = [];
    return { calls, command: async (_profile, script, _timeout, input) => { calls.push([script, input]); return { output: '' }; } };
};

test('parses users, groups, shells and lock flags', () => {
    const { users, groups, shells } = parseUsers([
        'root:x:0:0:root:/root:/bin/bash', 'ali:x:1000:1000:Ali,,,:/home/ali:/bin/sh', '@@',
        'root:x:0:', 'ali:x:1000:', 'sudo:x:27:ali', '@@', '# shells', '/bin/sh', '/bin/bash', '', '@@', 'ali:1', '@@',
    ].join('\n'));
    assert.deepEqual(users.map((u) => [u.name, u.group, u.groups, u.system, u.locked]), [
        ['root', 'root', [], true, null],
        ['ali', 'ali', ['sudo'], false, true],
    ]);
    assert.equal(groups.length, 3);
    assert.deepEqual(shells, ['/bin/sh', '/bin/bash']);
});

test('sends passwords on stdin only', async () => {
    const { calls, command } = recorder();
    await usersOperation(null, { action: 'users.add', name: 'ali', password: "s3cret':x", shell: '/bin/bash', groups: ['sudo'] }, command);
    await usersOperation(null, { action: 'users.password', name: 'ali', password: 'other' }, command);
    assert.deepEqual(calls, [
        ["set -e; useradd -m -s '/bin/bash' -G 'sudo' 'ali'; chpasswd", "ali:s3cret':x\n"],
        ['chpasswd', 'ali:other\n'],
    ]);
});

test('builds remove, lock and group commands', async () => {
    const { calls, command } = recorder();
    await usersOperation(null, { action: 'users.delete', name: 'ali', removeHome: true }, command);
    await usersOperation(null, { action: 'users.lock', name: 'ali', locked: true }, command);
    await usersOperation(null, { action: 'users.groups', name: 'ali', add: ['sudo'], remove: ['adm'] }, command);
    assert.deepEqual(calls.map(([script]) => script), ["userdel -r 'ali'", "usermod -L 'ali'", "set -e; gpasswd -a 'ali' 'sudo'; gpasswd -d 'ali' 'adm'"]);
});

test('rejects unsafe input before running anything', async () => {
    const { calls, command } = recorder();
    for (const body of [
        { action: 'users.add', name: 'Bad Name' },
        { action: 'users.add', name: '-x' },
        { action: 'users.add', name: 'ali', groups: ['a,b'] },
        { action: 'users.add', name: 'ali', home: 'relative' },
        { action: 'users.shell', name: 'ali', shell: '/bin/sh; reboot' },
        { action: 'users.password', name: 'ali', password: 'a\nroot:b' },
        { action: 'users.delete', name: 'root' },
        { action: 'users.group-delete', group: 'root' },
        { action: 'users.nope' },
    ]) await assert.rejects(usersOperation(null, body, command), { statusCode: 400 });
    assert.equal(calls.length, 0);
});
