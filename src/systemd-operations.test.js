import assert from 'node:assert/strict';
import test from 'node:test';
import { groupJournal, systemdOperation } from './systemd-operations.js';

const journalEntry = (id, seconds) => JSON.stringify({
    __CURSOR: `s=journal;i=${id}`,
    __REALTIME_TIMESTAMP: String(seconds * 1e6),
    PRIORITY: '4',
    MESSAGE: `Log entry ${id}`,
});

test('journal pagination preserves the time cutoff without mixing exclusive journalctl options', async () => {
    const since = 1790000000;
    const first = await systemdOperation(null, { action: 'journal.query', period: '15m', text: '[worker]' }, async (_profile, command) => {
        assert.match(command, /--since=/);
        assert.match(command, /--grep='\\\[worker\\\]'/);
        assert.doesNotMatch(command, /--after-cursor=/);
        return {
            output: [`@@since=${since}`, ...Array.from({ length: 31 }, (_, index) => journalEntry(index, since + 60 - index))].join('\n'),
        };
    });
    assert.equal(first.items.length, 30);
    assert.equal(first.nextCursor, `${since}|s=journal;i=29`);

    const older = await systemdOperation(null, { action: 'journal.query', period: '15m', cursor: first.nextCursor }, async (_profile, command) => {
        assert.doesNotMatch(command, /--since=/);
        assert.match(command, /--after-cursor='s=journal;i=29'/);
        return { output: [journalEntry(30, since + 30), journalEntry(31, since - 1)].join('\n') };
    });
    assert.deepEqual(older.items.map((item) => item.message), ['Log entry 30']);
    assert.equal(older.nextCursor, null);
});

test('decodes a byte-array MESSAGE that carries colour codes', async () => {
    const message = '\x1b[36mINFO\x1b[0m سلام';
    const { items } = await systemdOperation(null, { action: 'journal.query' }, async () => ({
        output: JSON.stringify({ __REALTIME_TIMESTAMP: '1000000', MESSAGE: [...new TextEncoder().encode(message)] }),
    }));
    assert.equal(items[0].message, message);
});

test('groups only adjacent journal entries with the same header, across pages', () => {
    const entry = (message, extra) => ({ timestamp: 5000, priority: '6', unit: 'a.service', source: 'a', pid: '1', message, ...extra });
    const groups = groupJournal([entry('1'), entry('2', { timestamp: 5999 }), entry('3', { pid: '2' }), entry('4')]);
    assert.deepEqual(groups.map((group) => group.items.map((item) => item.message)), [['1', '2'], ['3'], ['4']]);
    assert.equal(groups[0].continues, false);
    assert.equal(groupJournal([entry('5')], groups.at(-1).key)[0].continues, true);
    for (const change of [{ timestamp: 6000 }, { priority: '4' }, { unit: 'b.service' }, { source: 'b' }])
        assert.equal(groupJournal([entry('6', change)], groups.at(-1).key)[0].continues, false);
});
