import test from 'node:test';
import assert from 'node:assert/strict';
import { ansiColors, parseAnsi } from './ansi.js';

const plain = (input) => parseAnsi(input).map((segment) => segment.text).join('');

test('parses SGR styles, their off codes and resets', () => {
    assert.deepEqual(parseAnsi('+0330 \x1b[36mINFO\x1b[0m [1]'), [{ text: '+0330 ' }, { text: 'INFO', fg: 6 }, { text: ' [1]' }]);
    assert.deepEqual(parseAnsi('\x1b[1;2;3;4;7;9ma\x1b[22;23;24;27;29mb'), [
        { text: 'a', bold: true, dim: true, italic: true, underline: true, inverse: true, strike: true },
        { text: 'b' },
    ]);
    assert.deepEqual(parseAnsi('\x1b[31;42ma\x1b[39mb\x1b[49mc\x1b[97;100md\x1b[me'), [
        { text: 'a', fg: 1, bg: 2 }, { text: 'b', bg: 2 }, { text: 'c' }, { text: 'd', fg: 15, bg: 8 }, { text: 'e' },
    ]);
});

test('parses 256 and true colours in both forms', () => {
    const [a, b, c, d, e] = parseAnsi('\x1b[38;5;208ma\x1b[48;2;1;2;255mb\x1b[0;38:5:9mc\x1b[38:2::10:20:30md\x1b[0;38:2:10:20:30;1me');
    assert.equal(a.fg, 208);
    assert.equal(b.bg, '#0102ff');
    assert.equal(c.fg, 9);
    assert.equal(d.fg, '#0a141e');
    assert.deepEqual(e, { text: 'e', fg: '#0a141e', bold: true });
});

test('drops other sequences and survives malformed input', () => {
    assert.equal(plain('a\x1b[2J\x1b[1;5Hb\x1b]0;title\x07c\x1b]8;;http://x\x1b\\d\x1b(Be\x1bcf'), 'abcdef');
    assert.equal(plain('a\r\n\tb\x00\x07\x08\x7f'), 'a\n\tb');
    assert.equal(plain('a\x1b]0;unterminated\nb'), 'a\nb');
    for (const input of ['x\x1b', 'x\x1b[', 'x\x1b[38;5', 'x\x1b]', 'x\x9b31']) assert.equal(plain(input), 'x');
    for (const input of ['\x1b[38;5mx', '\x1b[38;2;1mx', '\x1b[38;5;999mx', '\x1b[38mx', '\x1b[>4;2mx'])
        assert.deepEqual(parseAnsi(input), [{ text: 'x' }]);
    assert.equal(plain('\x1b['.repeat(50000) + '1;'.repeat(50000)).length < 100000, true);
});

test('keeps colours readable on the terminal background', () => {
    assert.deepEqual(ansiColors({ fg: 1 }), { color: 'var(--term-red)', background: undefined });
    assert.deepEqual(ansiColors({ fg: 7, bg: 1 }), { color: 'var(--term)', background: 'var(--term-red)' });
    assert.deepEqual(ansiColors({ inverse: true }), { color: 'var(--term)', background: 'var(--term-white)' });
    assert.match(ansiColors({ fg: 0 }).color, /color-mix/);
    assert.notEqual(ansiColors({ fg: 16 }).color, '#000000');
    assert.deepEqual(ansiColors({ bg: 231 }), { color: '#000000', background: '#ffffff' });
});
