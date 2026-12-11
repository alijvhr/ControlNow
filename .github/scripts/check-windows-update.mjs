/* Contract: exercise the NSIS updater install in a custom path with real WebView storage. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const [previous, next] = process.argv.slice(2).map((path) => resolve(path));
const installDir = await mkdtemp(join(tmpdir(), 'ControlNow upgrade '));
const app = join(installDir, 'controlnow.exe');
const checksum = async () => createHash('sha256').update(await readFile(app)).digest('hex');
const install = (path, args) => exec(path, args, { windowsVerbatimArguments: true, timeout: 90000 });

const portProbe = createServer();
await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
const { port } = portProbe.address();
await new Promise((resolve) => portProbe.close(resolve));
process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${port}`;

const evaluate = async (target, expression) => {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    try {
        return await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('WebView evaluation timed out.')), 5000);
            socket.addEventListener('open', () => socket.send(JSON.stringify({
                id: 1,
                method: 'Runtime.evaluate',
                params: { expression, awaitPromise: true, returnByValue: true },
            })));
            socket.addEventListener('message', ({ data }) => {
                const { id, result, error } = JSON.parse(data);
                if (id !== 1) return;
                clearTimeout(timeout);
                if (error || result.exceptionDetails) reject(new Error('WebView evaluation failed.'));
                else resolve(result.result.value);
            });
            socket.addEventListener('error', () => {
                clearTimeout(timeout);
                reject(new Error('WebView debugging connection failed.'));
            });
        });
    } finally {
        socket.close();
    }
};

const vaultMarker = (write) => `new Promise((resolve, reject) => {
    const request = indexedDB.open('controlnow', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
        const db = request.result;
        try {
            const transaction = db.transaction('vault', ${JSON.stringify(write ? 'readwrite' : 'readonly')});
            const store = transaction.objectStore('vault');
            const row = ${write ? "store.put('persisted', 'upgrade-smoke')" : "store.get('upgrade-smoke')"};
            transaction.oncomplete = () => { db.close(); resolve(row.result); };
            transaction.onabort = () => { db.close(); reject(transaction.error); };
        } catch (error) {
            db.close();
            reject(error);
        }
    };
})`;

const waitForWebview = async () => {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
            const targets = await response.json();
            const page = targets.find(({ url, type }) => type === 'page' && /^https?:\/\/tauri\.localhost\//.test(url));
            if (page) return page;
        } catch {
            // WebView2 opens its debugging endpoint during startup.
        }
        await sleep(250);
    }
    throw new Error('ControlNow did not open its WebView.');
};

await install(previous, ['/S', `/D=${installDir}`]);
const oldChecksum = await checksum();
const oldApp = spawn(app, [], { stdio: 'ignore' });
const oldExit = new Promise((resolve, reject) => {
    oldApp.once('exit', resolve);
    oldApp.once('error', reject);
});
try {
    const page = await waitForWebview();
    await evaluate(page, vaultMarker(true));
    assert.equal(await evaluate(page, vaultMarker(false)), 'persisted');
    await sleep(2000);
    await exec('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${oldApp.pid}).CloseMainWindow()`]);
    await Promise.race([oldExit, sleep(10000, null, { ref: false }).then(() => { throw new Error('ControlNow stayed open.'); })]);
} finally {
    if (oldApp.exitCode === null) oldApp.kill();
}

// The quiet updater starts NSIS with /UPDATE. With no /D override, NSIS restores the installed directory.
await install(next, ['/S', '/UPDATE', '/R']);
assert.notEqual(await checksum(), oldChecksum, 'The same executable still occupies the original install path.');

// RunAsUser can receive a different environment from the runner. Start the updated app with the debugging port if needed.
await exec('powershell.exe', ['-NoProfile', '-Command',
    'Get-Process -Name controlnow -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow(); [void]$_.WaitForExit(10000) }']);
const updatedApp = spawn(app, [], { stdio: 'ignore' });
try {
    const page = await waitForWebview();
    assert.equal(await evaluate(page, vaultMarker(false)), 'persisted');
    console.log(`The update replaced ${app} in place and preserved the profile vault database.`);
} finally {
    updatedApp.kill();
}
