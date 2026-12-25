/* Contract: parse SGR terminal sequences into styled text segments; every other escape or control character is dropped. */

// CSI, OSC and other string sequences (ended by BEL, ST or the line), remaining escapes, then stray controls.
const SEQUENCE = /(?:\x1b\[|\x9b)([0-?]*)([ -/]*)([@-~]?)|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\n]*(?:\x07|\x9c|\x1b\\)?|\x1b[ -/]*[0-~]?|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const FLAGS = { 1: 'bold', 2: 'dim', 3: 'italic', 4: 'underline', 7: 'inverse', 9: 'strike' };
const OFF = { 22: ['bold', 'dim'], 23: ['italic'], 24: ['underline'], 27: ['inverse'], 29: ['strike'], 39: ['fg'], 49: ['bg'] };
const byte = (value) => value !== undefined && Number(value) <= 255;
const hex = (rgb) => `#${rgb.map((value) => Number(value).toString(16).padStart(2, '0')).join('')}`;

// A colour is a palette index (0-255) or '#rrggbb'.
const color = (mode, values) => {
    if (Number(mode) === 5) return byte(values[0]) ? Number(values[0]) : undefined;
    return values.length === 3 && values.every(byte) ? hex(values) : undefined;
};

const applySgr = (style, parameters) => {
    const groups = parameters.split(';');
    for (let index = 0; index < groups.length; index += 1) {
        const [head, ...sub] = groups[index].split(':');
        const code = Number(head);
        if (code === 38 || code === 48 || code === 58) {
            let value;
            if (sub.length) {
                // The colon form may carry an empty colour-space id before r:g:b.
                value = color(sub[0], Number(sub[0]) === 5 ? sub.slice(1) : sub.slice(1).slice(-3));
            } else {
                const mode = Number(groups[index + 1]);
                const size = mode === 5 ? 1 : mode === 2 ? 3 : 0;
                // Without a known mode the remaining parameters cannot be told apart.
                if (!size) return;
                value = color(mode, groups.slice(index + 2, index + 2 + size));
                index += size + 1;
            }
            if (value !== undefined && code !== 58) style[code === 38 ? 'fg' : 'bg'] = value;
        } else if (code === 0) Object.keys(style).forEach((key) => delete style[key]);
        else if (code === 4 && sub[0] === '0') delete style.underline;
        else if (FLAGS[code]) style[FLAGS[code]] = true;
        else if (OFF[code]) OFF[code].forEach((key) => delete style[key]);
        else if (code >= 30 && code <= 37) style.fg = code - 30;
        else if (code >= 40 && code <= 47) style.bg = code - 40;
        else if (code >= 90 && code <= 97) style.fg = code - 82;
        else if (code >= 100 && code <= 107) style.bg = code - 92;
    }
};

export const parseAnsi = (input) => {
    const segments = [];
    const style = {};
    let start = 0;
    let text = '';
    const flush = () => {
        if (text) segments.push({ text, ...style });
        text = '';
    };
    for (const match of input.matchAll(SEQUENCE)) {
        text += input.slice(start, match.index);
        start = match.index + match[0].length;
        const [, parameters, intermediate, final] = match;
        if (final === 'm' && !intermediate && /^[\d;:]*$/.test(parameters)) {
            flush();
            applySgr(style, parameters);
        }
    }
    text += input.slice(start);
    flush();
    return segments;
};

const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
const token = (index) => `var(--term-${index > 7 ? 'bright-' : ''}${NAMES[index % 8]})`;
const channels = (value) => [1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16));
const luminance = (rgb) => rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);

// Palette entries 16-255 are fixed by xterm: a 6x6x6 cube, then 24 greys.
const extended = (index) => {
    if (index > 231) return hex(Array(3).fill(8 + (index - 232) * 10));
    const n = index - 16;
    return hex([n / 36, (n / 6) % 6, n % 6].map((v) => (Math.floor(v) ? 55 + Math.floor(v) * 40 : 0)));
};

// Lighten until about 6:1 on --term, so the text stays above 4.5:1 even when dimmed.
const lighten = (value) => {
    let rgb = channels(value);
    while (luminance(rgb) < 0.33) rgb = rgb.map((v) => Math.ceil(v + (255 - v) * 0.1));
    return hex(rgb);
};

// Colours for a segment on the --term background, keeping text readable (WCAG 4.5:1).
export const ansiColors = ({ fg, bg, inverse }) => {
    if (inverse) [fg, bg] = [bg, fg ?? 7];
    const dark = bg === 0 || bg === 8;
    if (bg !== undefined && !dark) {
        // On a coloured background the text colour is chosen for contrast, not taken from the message.
        if (typeof bg === 'number' && bg < 16) return { color: 'var(--term)', background: token(bg) };
        const background = typeof bg === 'number' ? extended(bg) : bg;
        return { color: luminance(channels(background)) > 0.179 ? '#000000' : '#ffffff', background };
    }
    let color;
    if (fg === 0 || fg === 8) color = 'color-mix(in srgb, var(--term-bright-black), var(--term-ink))';
    else if (fg !== undefined) color = typeof fg === 'number' && fg < 16 ? token(fg) : lighten(typeof fg === 'number' ? extended(fg) : fg);
    return { color, background: dark ? 'var(--term-black)' : undefined };
};
