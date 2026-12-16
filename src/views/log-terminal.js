/* Contract: display Docker log snapshots in a read-only terminal with an optional line filter. */
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { terminalTheme } from '../terminal-theme.js';
import { bindTouchSelection } from '../terminal-selection.js';
import { writeClipboardText } from '../clipboard.js';

const escapeSequence = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])/g;
const rendition = /\x1b\[[0-9:;]*m/g;

const filterLines = (text, query) => {
    if (!query) return text;
    const matches = [];
    let style = '';
    const lines = text.split('\n');
    lines.forEach((line, index) => {
        if (line.replace(escapeSequence, '').toLowerCase().includes(query)) {
            matches.push(style, line, index < lines.length - 1 ? '\n' : '');
            style = '';
        } else {
            style += (line.match(rendition) ?? []).join('');
        }
    });
    return matches.join('');
};

export const mountLogTerminal = (element) => {
    const terminal = new Terminal({
        convertEol: true,
        disableStdin: true,
        fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono').trim(),
        fontSize: 12,
        scrollback: 10000,
        theme: terminalTheme(),
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    const unbindSelection = bindTouchSelection(terminal, element);
    const selected = () => terminal.getSelection();
    terminal.attachCustomKeyEventHandler((event) => {
        if (event.type === 'keydown' && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && selected()) {
            writeClipboardText(selected()).catch(() => {});
            return false;
        }
        return true;
    });
    const resize = () => {
        if (element.clientWidth && element.clientHeight) fit.fit();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();

    const updateTheme = () => { terminal.options.theme = terminalTheme(); };
    document.addEventListener('themechange', updateTheme);
    let output;
    let pending;
    const render = (next) => {
        if (output === next) return;
        output = next;
        const { baseY, viewportY } = terminal.buffer.active;
        const distance = baseY - viewportY;
        terminal.write(`\x1bc${next}`, () => {
            if (output === next) terminal.scrollToLine(Math.max(0, terminal.buffer.active.baseY - distance));
        });
    };
    terminal.onSelectionChange(() => {
        if (!terminal.hasSelection() && pending != null) {
            const next = pending;
            pending = null;
            render(next);
        }
    });
    return {
        update(text, query = '') {
            const next = filterLines(text, query.trim().toLowerCase()) || 'No log lines';
            if (terminal.hasSelection()) pending = next;
            else render(next);
        },
        // Copy button: the selection, else the whole filtered log without colour codes.
        text: () => selected() || (output ?? '').replace(escapeSequence, ''),
        dispose() {
            unbindSelection();
            observer.disconnect();
            document.removeEventListener('themechange', updateTheme);
            terminal.dispose();
        },
    };
};
