import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { archiveStem, archiveTree, archiveType, fileOperation, humanSize } from './file-operations.js';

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

test('archive entries nest into a tree, folders first', () => {
    const tree = archiveTree([
        { name: './b.txt', type: 'file', size: '1 B' },
        { name: 'src/', type: 'directory', size: '0 B' },
        { name: 'src/z.js', type: 'file', size: '2 B' },
        { name: 'lib/a/x.c', type: 'file', size: '3 B' },
    ]);
    const shape = (nodes) => nodes.map(({ name, type, size, children }) => [name, type, size, shape(children)]);
    assert.deepEqual(shape(tree), [
        ['lib', 'directory', '', [['a', 'directory', '', [['x.c', 'file', '3 B', []]]]]],
        ['src', 'directory', '0 B', [['z.js', 'file', '2 B', []]]],
        ['b.txt', 'file', '1 B', []],
    ]);
});

test('archive names are recognised by suffix', () => {
    const cases = { 'a.tar': 'tar', 'a.TAR.GZ': 'tar', 'a.tar.zst': 'tar', 'a.tgz': 'tar', 'a.txz': 'tar', 'a.zip': 'zip', 'a.war': 'zip', 'a.gz': 'gzip', 'a.bz2': 'bzip2', 'a.xz': 'xz', 'a.zst': 'zstd', 'a.txt': null, tar: null };
    for (const [name, type] of Object.entries(cases)) assert.equal(archiveType(name), type, name);
    assert.deepEqual(['my app.tar.bz2', 'a.ZIP', 'log.1.gz', 'a.txt'].map(archiveStem), ['my app', 'a', 'log.1', 'a.txt']);
});

// Mimics the SSH transport: merged, right-trimmed output and stderr as the error text.
const remote = async (_profile, script) => {
    const { stdout } = await exec('/bin/sh', ['-c', script]);
    return { output: stdout.trimEnd() };
};
const python = (code, ...args) => exec('python3', ['-I', '-c', code, ...args]);
const hasZip = await Promise.all([exec('unzip', ['-v']), python('import zipfile')]).then(() => true, () => false);
const zipCode = `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    for i in range(int(sys.argv[2])):
        z.writestr("it's a file %d" % i, 'hello')`;

for (const [suffix, create] of [
    ['tar.gz', (archive, source, names) => exec('tar', ['-czf', archive, '-C', source, ...names])],
    ['zip', (archive, _source, names) => python(zipCode, archive, String(names.length))],
]) {
    test(`${suffix}: lists, truncates, extracts without overwriting`, { skip: process.platform !== 'linux' || (suffix === 'zip' && !hasZip) }, async (t) => {
        const directory = await mkdtemp(join(tmpdir(), "controlnow-archive's-"));
        t.after(() => rm(directory, { recursive: true, force: true }));
        const source = join(directory, 'source');
        await mkdir(source);
        const names = Array.from({ length: 2500 }, (_, i) => `it's a file ${i}`);
        await Promise.all(names.map((name) => writeFile(join(source, name), 'hello')));
        const small = join(directory, `it's small.${suffix}`);
        const large = join(directory, `large.${suffix}`);
        const exact = join(directory, `exact.${suffix}`);
        await create(small, source, names.slice(0, 1));
        await create(large, source, names);
        await create(exact, source, names.slice(0, 2000));
        const list = (path) => fileOperation(null, { action: 'files.archive', path }, remote);

        assert.deepEqual(await list(small), { entries: [{ name: "it's a file 0", type: 'file', size: '5' }], truncated: false });
        for (const [path, truncated] of [[large, true], [exact, false]]) {
            const data = await list(path);
            assert.equal(data.entries.length, 2000);
            assert.equal(data.truncated, truncated);
        }

        const destination = join(directory, "out 'put");
        const extract = (path, destination) => fileOperation(null, { action: 'files.extract', path, destination }, remote);
        await extract(small, destination);
        assert.equal(await readFile(join(destination, "it's a file 0"), 'utf8'), 'hello');
        await assert.rejects(extract(small, destination), /already exists/);

        const corrupt = join(directory, `corrupt.${suffix}`);
        await writeFile(corrupt, (await readFile(large)).subarray(0, 200));
        const before = await readdir(directory);
        await assert.rejects(list(corrupt));
        await assert.rejects(extract(corrupt, join(directory, 'broken')));
        assert.deepEqual(await readdir(directory), before);
    });
}

test('zip: an entry skipped for its password fails the whole extraction', { skip: process.platform !== 'linux' || !hasZip }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'controlnow-locked-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'locked.zip');
    await python(zipCode, path, '2');
    // Flag the last central directory entry as encrypted.
    const data = await readFile(path);
    data[data.lastIndexOf('PK\x01\x02') + 8] |= 1;
    await writeFile(path, data);
    await assert.rejects(fileOperation(null, { action: 'files.extract', path, destination: join(directory, 'out') }, remote));
    assert.deepEqual(await readdir(directory), ['locked.zip']);
});

test('gz: previews text, flags binary and truncation, extracts to a file', { skip: process.platform !== 'linux' }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'controlnow-gzip-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const make = async (name, content) => {
        await writeFile(join(directory, name), content);
        await exec('gzip', [join(directory, name)]);
        return join(directory, `${name}.gz`);
    };
    const view = (path) => fileOperation(null, { action: 'files.archive', path }, remote);
    const path = await make("it's a log", 'one / two\n\n');
    assert.deepEqual(await view(path), { text: 'one / two\n\n', truncated: false });
    assert.deepEqual(await view(await make('binary', Buffer.from([0, 1, 2]))), { text: null, truncated: false });
    const long = await view(await make('long', 'é'.repeat(200000).replace(/^/, 'x')));
    assert.equal(long.truncated, true);
    assert.ok(long.text.startsWith('xé'));

    const destination = join(directory, 'plain');
    await fileOperation(null, { action: 'files.extract', path, destination }, remote);
    assert.equal(await readFile(destination, 'utf8'), 'one / two\n\n');
    const corrupt = join(directory, 'corrupt.gz');
    await writeFile(corrupt, 'not gzip');
    const before = await readdir(directory);
    await assert.rejects(view(corrupt));
    await assert.rejects(fileOperation(null, { action: 'files.extract', path: corrupt, destination: join(directory, 'broken') }, remote));
    assert.deepEqual(await readdir(directory), before);
});
