import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyChange, cronOperation, describeSchedule, parseCrontab, parseSystemCron, validateEntry } from './cron-operations.js';

const sample = 'MAILTO=me@example.com\n# backup\n*/5 * * * * /bin/a\n#controlnow-disabled @daily /bin/b\n';

test('parses jobs, skips env and comments, detects disabled lines', () => {
    const jobs = parseCrontab(sample);
    assert.deepEqual(jobs.map((j) => [j.index, j.schedule, j.command, j.enabled, j.hint]), [
        [2, '*/5 * * * *', '/bin/a', true, 'Every 5 minutes'],
        [3, '@daily', '/bin/b', false, 'Every day at 00:00'],
    ]);
    assert.equal(describeSchedule('30 4 * * *'), 'Every day at 04:30');
});

test('validation rejects bad schedules and multi-line commands', () => {
    assert.throws(() => validateEntry({ schedule: '* * * *', command: 'x' }), /Schedule/);
    assert.throws(() => validateEntry({ schedule: '@nope', command: 'x' }), /Schedule/);
    assert.throws(() => validateEntry({ schedule: '@daily', command: 'a\nb' }), /single/);
    assert.deepEqual(validateEntry({ schedule: ' 0  1 * * * ', command: ' x ' }), { schedule: '0 1 * * *', command: 'x' });
});

test('changes preserve foreign lines and guard against stale edits', () => {
    const jobs = parseCrontab(sample);
    const toggled = applyChange(sample, { ...jobs[0], toggle: true });
    assert.equal(toggled, sample.replace('*/5', '#controlnow-disabled */5'));
    assert.equal(applyChange(sample, { ...jobs[1], toggle: true }), sample.replace('#controlnow-disabled ', ''));
    assert.equal(applyChange(sample, { ...jobs[0], remove: true }), 'MAILTO=me@example.com\n# backup\n#controlnow-disabled @daily /bin/b\n');
    assert.equal(applyChange('', { index: null, entry: { schedule: '@reboot', command: 'x' } }), '@reboot x\n');
    assert.throws(() => applyChange(sample, { ...jobs[0], raw: 'other', remove: true }), /changed/);
});

test('operations read and write through the host command runner', async () => {
    const scripts = [];
    const command = async (_p, script) => {
        scripts.push(script);
        return { output: script.includes('crontab -l') ? sample : script.includes('/etc/cron.d') ? '@@/etc/crontab\n17 * * * * root run-parts /x\n' : '' };
    };
    const list = await cronOperation(null, { action: 'cron.list' }, command);
    assert.equal(list.items.length, 2);
    assert.deepEqual(list.system.map((j) => [j.file, j.user, j.command]), [['/etc/crontab', 'root', 'run-parts /x']]);
    await cronOperation(null, { action: 'cron.delete', index: 2, raw: '*/5 * * * * /bin/a' }, command);
    const write = scripts.at(-1);
    assert.match(write, /base64 -d \| crontab -$/);
    const encoded = /printf %s '([^']+)'/.exec(write)[1];
    assert.equal(Buffer.from(encoded, 'base64').toString(), 'MAILTO=me@example.com\n# backup\n#controlnow-disabled @daily /bin/b\n');
});

test('system cron parsing keeps per-file line numbers and disabled state', () => {
    const jobs = parseSystemCron('@@/etc/crontab\n# c\n17 * * * * root a\n\n@@/etc/cron.d/x\n#controlnow-disabled @daily www b\n5 4 * * *\troot c  \n');
    assert.deepEqual(jobs.map((j) => [j.file, j.index, j.enabled, j.user, j.command, j.raw]), [
        ['/etc/crontab', 1, true, 'root', 'a', '17 * * * * root a'],
        ['/etc/cron.d/x', 0, false, 'www', 'b', '#controlnow-disabled @daily www b'],
        ['/etc/cron.d/x', 1, true, 'root', 'c', '5 4 * * *\troot c  '],
    ]);
});

test('system changes reject bad paths, bad users and delete', async () => {
    const command = async () => assert.fail('must not reach the host');
    const body = { action: 'cron.save', file: '/etc/cron.d/x', index: 0, raw: '@daily root a', schedule: '@daily', user: 'root', command: 'a' };
    for (const file of ['/etc/passwd', '/etc/cron.d/..', '/etc/cron.d/.', '/etc/cron.d/a/b', '/tmp/x', '']) {
        await assert.rejects(cronOperation(null, { ...body, file }, command), /Invalid cron file/);
    }
    await assert.rejects(cronOperation(null, { ...body, user: 'a b' }, command), /user/);
    await assert.rejects(cronOperation(null, { ...body, raw: '# comment' }, command), /Invalid cron job/);
    await assert.rejects(cronOperation(null, { ...body, index: -1 }, command), /Invalid cron job/);
    await assert.rejects(cronOperation(null, { ...body, action: 'cron.delete' }, command), /cannot be deleted/);
});

test('the system script replaces one line and leaves the rest of the file alone', { skip: process.platform !== 'linux' }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'cron-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'x');
    const raw = "5 4 * * * root echo 'it''s'  ";
    const before = `# head  \n\n${raw}\n@daily root b \n\n# tail`;
    writeFileSync(path, before);
    chmodSync(path, 0o640);
    const command = async (_p, script) => ({ output: execFileSync('/bin/sh', ['-c', script.replace("'/etc/cron.d/x'", `'${path}'`)], { encoding: 'utf8', stdio: 'pipe' }) });
    const body = { file: '/etc/cron.d/x', index: 2, raw };
    await cronOperation(null, { ...body, action: 'cron.toggle' }, command);
    assert.equal(readFileSync(path, 'utf8'), before.replace(raw, `#controlnow-disabled ${raw}`));
    await cronOperation(null, { ...body, action: 'cron.save', raw: `#controlnow-disabled ${raw}`, schedule: '@hourly', user: 'www', command: "printf '%s\\n' x" }, command);
    const after = before.replace(raw, "#controlnow-disabled @hourly www printf '%s\\n' x");
    assert.equal(readFileSync(path, 'utf8'), after);
    assert.equal(statSync(path).mode & 0o777, 0o640);
    await assert.rejects(cronOperation(null, { ...body, action: 'cron.toggle' }, command), /changed on the host/);
    assert.equal(readFileSync(path, 'utf8'), after);
    assert.deepEqual(readdirSync(dir), ['x']);
});
