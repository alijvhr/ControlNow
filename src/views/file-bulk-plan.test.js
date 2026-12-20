import assert from 'node:assert/strict';
import test from 'node:test';
import { planFileRenames } from './file-bulk-plan.js';

test('bulk rename keeps unchanged names and expands regex groups', () => {
    const names = ['example.TXT', 'notes.md', 'other.txt'];
    assert.deepEqual(planFileRenames(names, names, '^(.*)\\.txt$', '$1.bak', 'giu'), [
        { name: 'example.TXT', next: 'example.bak' },
        { name: 'other.txt', next: 'other.bak' },
    ]);
});

test('bulk rename rejects duplicate targets and existing entries before any operation', () => {
    const names = ['a.txt', 'b.txt'];
    assert.throws(() => planFileRenames(names, names, '^.*$', 'same', 'u'), /already exists/);
    assert.throws(() => planFileRenames(names, [...names, 'a.bak'], '\\.txt$', '.bak', 'u'), /already exists/);
});

test('bulk rename rejects paths and names beyond the filesystem byte limit', () => {
    const names = ['file.txt'];
    for (const invalid of ['..', '\u0000', 'elsewhere/file', 'é'.repeat(128)]) {
        assert.throws(() => planFileRenames(names, names, '^.*$', invalid, 'u'), /Invalid new name/);
    }
});
