/* Contract: NSIS update mode replaces the installed binary and preserves app data. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const [previous, next] = process.argv.slice(2).map((path) => resolve(path));
const { identifier } = JSON.parse(await readFile(new URL('../../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
const installDir = await mkdtemp(join(tmpdir(), 'ControlNow upgrade '));
const app = join(installDir, 'controlnow.exe');
const checksum = async () => createHash('sha256').update(await readFile(app)).digest('hex');
const install = (path, args) => exec(path, args, { windowsVerbatimArguments: true, timeout: 90000 });

await install(previous, ['/S', `/D=${installDir}`]);
const oldChecksum = await checksum();
const dataDirectories = [process.env.LOCALAPPDATA, process.env.APPDATA].map((root) => join(root, identifier));
const marker = 'ControlNow upgrade fixture';
for (const directory of dataDirectories) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'upgrade-smoke.txt'), marker, { flag: 'wx' });
}

// shortcut: CI checks the installer against on-disk fixtures until an interactive WebView2 runner is available.
// No /D override: update mode must reuse the install location registered by the existing version.
await install(next, ['/S', '/UPDATE']);
assert.notEqual(await checksum(), oldChecksum, 'The original executable was not replaced.');
for (const directory of dataDirectories)
    assert.equal(await readFile(join(directory, 'upgrade-smoke.txt'), 'utf8'), marker);
console.log('NSIS replaced the binary in place and preserved the local and roaming data.');
