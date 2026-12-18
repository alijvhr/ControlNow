import assert from 'node:assert/strict';
import test from 'node:test';
import { ciHookTemplate, ciOperation, parseHookFiles } from './ci-operations.js';

test('parses the service state and hook files, flagging disabled and invalid files', () => {
    const output = ['active', '/etc/webhook.conf', '[{"id":"push","execute-command":"/usr/local/bin/ci"}]',
        '/etc/webhook.d/app.json', ciHookTemplate('app'), '/etc/webhook.d/old.json.disabled', '{bad', ''].join('\0');
    const { service, files } = parseHookFiles(output);
    assert.equal(service, 'active');
    assert.deepEqual(files.map((f) => [f.name, f.main, f.enabled, f.hooks.map((h) => h.id), Boolean(f.error)]), [
        ['webhook.conf', true, true, ['push'], false],
        ['app', false, true, ['app'], false],
        ['old', false, false, [], true],
    ]);
});

test('validates names and moves files between .json and .json.disabled', async () => {
    const scripts = [];
    const command = async (_profile, script, _timeout, input) => { scripts.push([script, input]); return { output: '' }; };
    await assert.rejects(ciOperation(null, { action: 'ci.disable', name: '../x' }, command), /Invalid/);
    await assert.rejects(ciOperation(null, { action: 'ci.create', name: 'Bad Name' }, command), /lowercase/);
    await ciOperation(null, { action: 'ci.disable', name: 'app' }, command);
    assert.match(scripts[0][0], /mv -T -- '\/etc\/webhook\.d\/app\.json' '\/etc\/webhook\.d\/app\.json\.disabled'/);
    await ciOperation(null, { action: 'ci.create', name: 'my-app' }, command);
    assert.equal(JSON.parse(scripts[1][1])[0]['pass-arguments-to-command'][0].name, 'my-app');
});
