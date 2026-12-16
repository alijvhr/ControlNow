import assert from 'node:assert/strict';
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
