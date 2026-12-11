import assert from 'node:assert/strict';
import { test } from 'node:test';
import { textPage } from './file-preview.js';

test('text preview preserves lines and starts the next page at the correct line number', () => {
    const content = 'سلام\r\n'.repeat(200) + 'آخر\n';
    const first = textPage(content);
    assert.deepEqual(first.lines, Array(200).fill('سلام'));
    assert.deepEqual(first.next, { offset: 1200, line: 201 });
    assert.deepEqual(textPage(content, first.next), { lines: ['آخر', ''], next: null });
});

test('very long lines page without breaking Unicode or increasing the line number', () => {
    const line = 'a'.repeat(128 * 1024 - 1) + '😀';
    const content = line + 'ب\r\nپ';
    const first = textPage(content);
    assert.deepEqual(first.lines, [line]);
    assert.deepEqual(first.next, { offset: line.length, line: 1 });
    assert.deepEqual(textPage(content, first.next), { lines: ['ب', 'پ'], next: null });
});
