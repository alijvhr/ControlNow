import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileOperation } from './file-operations.js';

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
