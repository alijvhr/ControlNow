import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOperator } from './host-operations.js';

const sandbox = (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'host-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const shell = (script) => ({ output: execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8', stdio: 'pipe' }) });

test('lists Nginx templates in nested and linked directories', { skip: process.platform !== 'linux' }, async (t) => {
    const dir = sandbox(t);
    const root = join(dir, 'templates');
    const operate = createOperator({ command: async (_p, script) => {
        const { output } = shell(script.replaceAll('/etc/nginx/templates', root));
        return { output: output.replaceAll(root, '/etc/nginx/templates') };
    } });
    assert.deepEqual(await operate(null, { action: 'nginx.templates' }), { items: [] });
    mkdirSync(join(root, 'cdn', 'deep dir'), { recursive: true });
    mkdirSync(join(dir, 'shared'));
    writeFileSync(join(root, 'top.nginx'), '');
    writeFileSync(join(root, 'cdn', 'deep dir', "it's.nginx"), '');
    writeFileSync(join(dir, 'shared', 'x.nginx'), '');
    symlinkSync(join(dir, 'shared'), join(root, 'linked'));
    symlinkSync(root, join(root, 'cdn', 'loop'));
    const { items } = await operate(null, { action: 'nginx.templates' });
    assert.deepEqual(items.map(({ name }) => name).sort(), ["cdn/deep dir/it's.nginx", 'linked/x.nginx', 'top.nginx']);
    assert.equal(items.find(({ name }) => name === 'linked/x.nginx').readPath, join(dir, 'shared', 'x.nginx'));
});

test('clears a log in place and refuses anything that is not a file', { skip: process.platform !== 'linux' }, async (t) => {
    const dir = sandbox(t);
    const operate = createOperator({ command: async (_p, script) => shell(script) });
    const path = join(dir, "site's access.log");
    writeFileSync(path, 'line\n');
    await operate(null, { action: 'nginx.log-clear', path });
    assert.equal(readFileSync(path, 'utf8'), '');
    await assert.rejects(operate(null, { action: 'nginx.log-clear', path: join(dir, 'missing.log') }), /unavailable/);
    await assert.rejects(operate(null, { action: 'nginx.log-clear', path: 'relative.log' }), /Invalid log path/);
});

test('compose items name the service behind each container', async () => {
    const output = 'app\tcompose.yaml\tweb=running,db=exited\t\t\nbroken\tcompose.yaml\tunknown\t\t\nidle\tcompose.yaml\t\t\t';
    const { items } = await createOperator({ command: async () => ({ output }) })(null, { action: 'compose.list' });
    assert.deepEqual(items.map(({ status, tone, containers }) => [status, tone, containers.map(({ service }) => service)]), [
        ['exited, running', 'positive', ['web', 'db']],
        ['unknown', 'warning', []],
        ['Not started', 'neutral', []],
    ]);
});
