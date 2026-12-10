import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    containerCounts, containerTone, cpuPercent, dedupePorts, filterContainers, fmtAge, fmtBytes, fmtDuration, fmtRate,
    isValidImageRef, looksSecret, lastN, projectChips, pushSample, rate,
} from './metrics.js';

const c = (o) => ({ id: 'a'.repeat(12), name: 'web', image: 'nginx', state: 'running', statusText: 'Up 1 hour', project: '', ...o });

test('fmtBytes / fmtRate / fmtDuration', () => {
    assert.equal(fmtBytes(0), '0 B');
    assert.equal(fmtBytes(1536), '1.50 KB');
    assert.equal(fmtBytes(5 * 1024 ** 3), '5.00 GB');
    assert.equal(fmtBytes(NaN), '—');
    assert.equal(fmtRate(2048), '2.00 KB/s');
    assert.equal(fmtDuration(90061), '1d 1h');
    assert.equal(fmtDuration(3700), '1h 1m');
    assert.equal(fmtAge(1e9, 1e12 + 7200_000), '2h 0m ago');
    assert.equal(fmtAge('3 days ago'), '3 days ago');
    assert.equal(fmtAge('2026-11-01 10:00:00 +0000 UTC', Date.parse('2026-11-01T12:00:00Z')), '2h 0m ago');
});

test('cpuPercent from jiffy deltas', () => {
    assert.equal(cpuPercent({ total: 100, idle: 50 }, { total: 200, idle: 100 }), 50);
    assert.equal(cpuPercent(null, { total: 1, idle: 1 }), null);
    assert.equal(cpuPercent({ total: 5, idle: 1 }, { total: 5, idle: 1 }), null);
});

test('rate from byte deltas', () => {
    assert.equal(rate(1000, 4000, 3), 1000);
    assert.equal(rate(4000, 1000, 3), 0);
    assert.equal(rate(1, 2, 0), null);
});

test('pushSample trims, lastN windows', () => {
    const a = [];
    for (let i = 0; i < 50; i++) pushSample(a, i, 45);
    assert.equal(a.length, 45);
    assert.equal(lastN(a, '2m').length, 40);
});

test('container tone and counts', () => {
    assert.equal(containerTone(c()), 'ok');
    assert.equal(containerTone(c({ statusText: 'Up 1 hour (unhealthy)' })), 'bad');
    assert.equal(containerTone(c({ state: 'exited', statusText: 'Exited (0) 2 days ago' })), '');
    assert.equal(containerTone(c({ state: 'exited', statusText: 'Exited (137) 2 days ago' })), 'bad');
    const list = [c(), c({ state: 'restarting' }), c({ state: 'exited', statusText: 'Exited (0) 1h ago' })];
    assert.deepEqual(containerCounts(list), { running: 1, issues: 1, stopped: 1 });
});

test('filter by chip and search; project chips with Standalone', () => {
    const list = [
        c({ name: 'shop-web', project: 'shop' }),
        c({ name: 'shop-db', image: 'mysql', project: 'shop', state: 'exited', statusText: 'Exited (1) 1h ago' }),
        c({ name: 'redis' }),
    ];
    assert.equal(filterContainers(list, { chip: 'proj:shop' }).length, 2);
    assert.equal(filterContainers(list, { chip: 'standalone' })[0].name, 'redis');
    assert.equal(filterContainers(list, { chip: 'issues' })[0].name, 'shop-db');
    assert.equal(filterContainers(list, { chip: 'stopped' }).length, 1);
    assert.equal(filterContainers(list, { query: 'MYSQL' }).length, 1);
    assert.deepEqual(projectChips(list).map((x) => [x.key, x.count]), [['proj:shop', 2], ['standalone', 1]]);
    assert.deepEqual(projectChips([c()]), []);
});

test('ports, secrets, image refs', () => {
    assert.equal(dedupePorts([{ host: 80, container: 80, protocol: 'tcp' }, { host: 80, container: 80, protocol: 'tcp' }, { container: 9000 }]).length, 2);
    assert.ok(looksSecret('DB_PASSWORD'));
    assert.ok(!looksSecret('APP_ENV'));
    assert.ok(isValidImageRef('ghcr.io/a/b:1.2'));
    assert.ok(!isValidImageRef('a; rm -rf /'));
});
