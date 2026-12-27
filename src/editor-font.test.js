import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultFont, normalizeFont } from './editor-font.js';

test('normalizeFont clamps size and line height and rejects unsafe families', () => {
    assert.deepEqual(normalizeFont({}), defaultFont);
    assert.deepEqual(normalizeFont({ family: '"Fira Code", monospace', size: 99.4, lineHeight: '2' }),
        { family: '"Fira Code", monospace', size: 40, lineHeight: 2 });
    assert.equal(normalizeFont({ size: 2 }).size, 8);
    assert.equal(normalizeFont({ size: 'x' }).size, 13);
    assert.equal(normalizeFont({ lineHeight: 9 }).lineHeight, 1.6);
    assert.equal(normalizeFont({ family: 'x;}</style><script>' }).family, '');
});
