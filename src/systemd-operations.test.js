import assert from 'node:assert/strict';
import test from 'node:test';
import { systemdOperation } from './systemd-operations.js';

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
