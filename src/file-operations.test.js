import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileOperation, humanSize } from './file-operations.js';

const exec = promisify(execFile);

test('disk usage reports the parent and each immediate file and directory', { skip: process.platform !== 'linux' }, async (t) => {
    const path = await mkdtemp(join(tmpdir(), "controlnow-disk's-"));
    t.after(() => rm(path, { recursive: true, force: true }));
    const directory = join(path, 'folder');
    const regular = join(path, 'file\tname');
    const hidden = join(path, '.hidden');
    const alias = join(path, 'hard link');
    await mkdir(directory);
    await writeFile(regular, 'fixture contents');
    await writeFile(hidden, 'hidden contents');
    await writeFile(join(directory, 'nested'), 'nested contents');
    await link(regular, alias);

    const { sizes } = await fileOperation(null, { action: 'files.size', path }, async (_profile, script) => {
        const { stdout } = await exec('/bin/sh', ['-c', script]);
        return { output: stdout.trimEnd() };
    });
    const usage = new Map(sizes.map((entry) => [entry.path, entry.size]));
    const { stdout: expectedTotal } = await exec('du', ['-h', '-s', '-x', '--', path]);
    assert.deepEqual([...usage.keys()].sort(), [path, directory, regular, hidden, alias].sort());
    assert.equal(usage.get(path), expectedTotal.split('\t')[0]);
    assert.equal(usage.get(regular), usage.get(alias));
    assert.ok(usage.get(regular));
});

const run = async (_profile, script) => {
    const { stdout } = await exec('/bin/sh', ['-c', script]);
    return { output: stdout };
};

test('listing parses tricky names, types and sizes without SFTP', { skip: process.platform !== 'linux' }, async (t) => {
    const path = await mkdtemp(join(tmpdir(), "controlnow-list's-"));
    t.after(() => rm(path, { recursive: true, force: true }));
    await mkdir(join(path, "dir 'q' \"d\""));
    await writeFile(join(path, "dir 'q' \"d\"", 'in ner\tfile'), 'x');
    await writeFile(join(path, 'a b'), 'x'.repeat(2000));
    await writeFile(join(path, 'new\nline'), 'x');
    await symlink('a b', join(path, 'link'));

    const data = await fileOperation(null, { action: 'files.tree', path }, run);
    const byName = new Map(data.entries.map((entry) => [entry.name, entry]));
    assert.deepEqual([...byName.keys()].sort(), ["a b", "dir 'q' \"d\"", 'link']);
    assert.deepEqual(byName.get('a b'), { name: 'a b', type: 'file', size: '2.0K' });
    assert.equal(byName.get('link').type, 'symlink');
    assert.equal(byName.get("dir 'q' \"d\"").type, 'directory');
    assert.deepEqual(data.children.map((c) => [c.path, c.entries]), [[`${path}/dir 'q' "d"`, [{ name: 'in ner\tfile', type: 'file', size: '1' }]]]);
});

test('humanSize follows ls -h', () => {
    assert.deepEqual([0, 1023, 1024, 4096, 10240, 1536, 1048576].map(humanSize), ['0', '1023', '1.0K', '4.0K', '10K', '1.5K', '1.0M']);
});

test('mkdir validates the name and fails when it exists', { skip: process.platform !== 'linux' }, async (t) => {
    const path = await mkdtemp(join(tmpdir(), 'controlnow-mkdir-'));
    t.after(() => rm(path, { recursive: true, force: true }));
    for (const name of ['', '.', '..', 'a/b', 'a\nb'])
        await assert.rejects(fileOperation(null, { action: 'files.mkdir', path, name }, run), /without slashes/);
    await fileOperation(null, { action: 'files.mkdir', path, name: "it's new" }, run);
    assert.ok((await stat(join(path, "it's new"))).isDirectory());
    await assert.rejects(fileOperation(null, { action: 'files.mkdir', path, name: "it's new" }, run));
});

test('permissions use absolute paths and exact octal modes for regular files and directories', { skip: process.platform !== 'linux' }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'controlnow-chmod-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "it's a file");
    await writeFile(path, '', { mode: 0o600 });
    const alias = join(directory, 'alias');
    await symlink(path, alias);

    const getMode = (path) => fileOperation(null, { action: 'files.mode', path }, run);
    const chmod = (path, mode) => fileOperation(null, { action: 'files.chmod', path, mode }, run);
    assert.deepEqual(await getMode(path), { mode: '600' });
    await chmod(path, '754');
    assert.deepEqual(await getMode(path), { mode: '754' });
    await assert.rejects(chmod(path, '888'), /octal/);
    await assert.rejects(chmod(alias, '777'), /regular file or directory/);
    assert.deepEqual(await getMode(path), { mode: '754' });
    await chmod(directory, '2750');
    assert.deepEqual(await getMode(directory), { mode: '2750' });
    await chmod(directory, '750');
    assert.deepEqual(await getMode(directory), { mode: '750' });
});
