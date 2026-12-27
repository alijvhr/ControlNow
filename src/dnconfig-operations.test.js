import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, statSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dnconfigOperation } from './dnconfig-operations.js';

test('dnconfig installs the released tool and defaults directly, then reuses the executable', { skip: process.platform === 'win32' }, async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'dnconfig-operation-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const bin = join(folder, 'bin');
    mkdirSync(bin);
    const token = "fixture'$token";
    const log = join(folder, 'log');
    const fixture = join(folder, 'release');
    writeFileSync(fixture, `#!/bin/sh
case "$1" in
    --help) printf '%s\\n' ' --initial-config --docker --nginx <repo> discard <path>';;
    install|list|new|sync|config-ci)
        [ "$2" = show ] && { printf 'repo %s\n' "$3"; exit 0; };
        [ "$2" = discard ] || [ "$CONFIG_TOKEN" = "$FIXTURE_TOKEN" ] || exit 23;
        printf '%s\\n' "$*" >> "$FIXTURE_LOG";
        ;;
    *) printf '%s\\n' "$*" >> "$FIXTURE_LOG";;
esac
`);
    const mock = (name, script) => {
        const path = join(bin, name);
        writeFileSync(path, `#!/bin/sh\n${script}\n`);
        chmodSync(path, 0o755);
    };
    mock('id', 'echo 0');
    mock('curl', String.raw`
        url=
        while [ "$#" -gt 0 ]; do
            case "$1" in -o) out=$2; shift ;; https://*) url=$1 ;; esac
            shift
        done
        case "$url" in
            */releases/latest) echo '{"browser_download_url":"https://git.alijvhr.ir/operations/config/releases/download/v1.7.0/install.sh"}' ;;
            */releases/download/v1.7.0/install.sh) cp "$FIXTURE_RELEASE" "$out" ;;
            *) exit 1 ;;
        esac
    `);
    const command = async (_profile, script, _timeout, input) => {
        assert.ok(!script.includes(token));
        const { stdout, stderr, status } = spawnSync('/bin/sh', ['-c', script.replaceAll('/usr/local/bin', bin).replaceAll('/var/lib/controlnow', join(folder, 'state'))], {
            env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, FIXTURE_TOKEN: token, FIXTURE_LOG: log, FIXTURE_RELEASE: fixture },
            input,
            encoding: 'utf8',
        });
        assert.equal(status, 0, stderr || stdout);
        return { output: stdout };
    };
    const run = (action, args) => dnconfigOperation({}, { action: `dnconfig.${action}`, ...args }, command);

    assert.equal((await run('probe')).available, false);
    assert.match((await run('install-defaults', { token })).output, /Installed/);
    assert.equal((await run('probe')).available, true);
    assert.doesNotMatch((await run('install-defaults', { token })).output, /Installed/);
    mock('dnconfig', 'echo "usage: dnconfig --nginx"');
    assert.match((await run('install-defaults', { token })).output, /Installed/);
    await run('setup', { item: 'docker' });
    await run('install', { repository: 'config-ci', token });
    await run('list', { token });
    const live = join(folder, "it's live.conf");
    writeFileSync(live, 'server\n');
    assert.deepEqual(await run('show', { repository: 'config-ci', paths: [live] }),
        { path: live, original: `repo HEAD:${live.slice(1)}\n`, current: 'server\n' });
    await run('add', { repository: 'config-ci', paths: [live, '/etc/x'], token });
    mock('dnconfig', 'echo "usage: dnconfig <repo> add <path>"');
    assert.match((await run('discard', { repository: 'config-ci', paths: ['/etc/x'] })).output, /Installed/);
    await run('new', { repository: 'config-host', paths: ['/etc/x/'], token });
    await run('reset', { repository: 'config-ci', paths: ['/etc/x'], token });
    await run('reset', { repository: 'config-ci', paths: [], token });
    const device = '0f0e0d0c-0b0a-4908-8706-050403020100';
    assert.deepEqual(await run('token-read', { device }), { sealed: '' });
    await run('token-save', { device, sealed: 'aXY=.ZGF0YQ==' });
    assert.deepEqual(await run('token-read', { device }), { sealed: 'aXY=.ZGF0YQ==' });
    assert.equal(statSync(join(folder, 'state/dnconfig-tokens', device)).mode & 0o777, 0o600);
    await run('token-forget', { device });
    assert.deepEqual(await run('token-read', { device }), { sealed: '' });
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
        '--initial-config', 'install config-ubuntu', '--initial-config', 'install config-ubuntu',
        '--initial-config', 'install config-ubuntu',
        '--docker', 'install config-ci', 'list',
        `config-ci add ${live} /etc/x`, 'config-ci discard /etc/x', 'new config-host /etc/x',
        'config-ci discard /etc/x', 'sync config-ci', 'sync config-ci',
    ]);
});

test('dnconfig rejects unknown setup items, invalid repositories, and invalid token input', async () => {
    const command = () => assert.fail('Invalid requests must fail before opening SSH.');
    const run = (action, args) => dnconfigOperation({}, { action: `dnconfig.${action}`, ...args }, command);
    await assert.rejects(run('setup', { item: '__proto__' }), /valid dnconfig setup item/);
    await assert.rejects(run('install', { repository: 'config-ubuntu; exit' }), /valid config repository/);
    await assert.rejects(run('list', { token: 'one\ntwo' }), /valid Gitea repository token/);
    await assert.rejects(run('install-defaults'), /repository token to install/);
    await assert.rejects(run('add', { repository: 'config-ci', paths: [] }), /up to 500 files/);
    await assert.rejects(run('add', { repository: 'config-ci', paths: ['etc/x'] }), /absolute path/);
    for (const action of ['add', 'new']) {
        for (const path of ['/etc/file.conf', '/etc/conf.d']) {
            await assert.rejects(run(action, { repository: 'config-ci', paths: [path] }), /Gitea repository token/);
        }
    }
    await assert.rejects(run('discard', { repository: 'config-ci', paths: ['/etc/../x'] }), /dot segments/);
    await assert.rejects(run('new', { repository: 'config-ci', paths: ['/'] }), /below the root/);
    await assert.rejects(run('reset', { repository: 'config-ci; exit' }), /valid config repository/);
    await assert.rejects(run('reset', { repository: 'config-ci', paths: ['etc/x'] }), /absolute path/);
    await assert.rejects(run('token-read', { device: '../x' }), /device/);
    await assert.rejects(run('token-save', { device: '0f0e0d0c-0b0a-4908-8706-050403020100', sealed: "a.b'; rm" }), /sealed token/);
    await assert.rejects(run('show', { repository: 'config-ci', paths: ['/a', '/b'] }), /one file/);
});

test('dnconfig redacts a token echoed by the host command', async () => {
    const token = 'fixture-secret';
    const body = { action: 'dnconfig.add', repository: 'config-ci', paths: ['/etc/example'], token };
    const output = `Response for ${token}`;
    assert.deepEqual(await dnconfigOperation({}, body, async () => ({ output })), { output: 'Response for [redacted]' });
    await assert.rejects(dnconfigOperation({}, body, async () => { throw output; }),
        (error) => error === 'Response for [redacted]');
    await assert.rejects(dnconfigOperation({}, body, async () => {
        throw Object.assign(new Error(output), { statusCode: 422 });
    }), { message: 'Response for [redacted]', statusCode: 422 });
});
