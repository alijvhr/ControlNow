/* Contract: shared file editor, syntax modes, theme, and editing shortcuts. */
import CodeMirror from 'codemirror';
import 'codemirror/lib/codemirror.css';
import 'codemirror/theme/darcula.css';
import 'codemirror/addon/edit/matchbrackets.js';
import 'codemirror/addon/fold/indent-fold.js';
import 'codemirror/mode/shell/shell.js';
import 'codemirror/mode/nginx/nginx.js';
import 'codemirror/mode/dockerfile/dockerfile.js';
import 'codemirror/mode/yaml/yaml.js';
import 'codemirror/mode/javascript/javascript.js';
import 'codemirror/mode/python/python.js';
import 'codemirror/mode/xml/xml.js';
import 'codemirror/mode/css/css.js';
import 'codemirror/mode/sql/sql.js';
import 'codemirror/mode/php/php.js';
import { isDark } from './ui.js';
import { mountEditorSearch } from './file-editor-search.js';
import './editor-font.js';
import './file-editor.css';

export const editorMode = (path) => {
    const name = path.split('/').pop().toLowerCase();
    if (name.includes('dockerfile')) return 'dockerfile';
    if (name.endsWith('.conf') || name.includes('nginx')) return 'nginx';
    if (/\.(yaml|yml)$/.test(name)) return 'yaml';
    if (name.endsWith('.json')) return 'application/json';
    if (/\.(js|mjs|cjs)$/.test(name)) return 'javascript';
    if (/\.(ts|mts|cts)$/.test(name)) return 'application/typescript';
    if (name.endsWith('.php')) return 'application/x-httpd-php';
    if (name.endsWith('.py')) return 'python';
    if (/\.(xml|html)$/.test(name)) return 'xml';
    if (name.endsWith('.css')) return 'css';
    if (name.endsWith('.sql')) return 'sql';
    return 'shell';
};

const { Pos, cmpPos } = CodeMirror;

const lineGroups = (editor) => {
    const groups = [];
    for (const range of editor.listSelections()) {
        const { line: first } = range.from();
        const { line, ch } = range.to();
        const last = line - Number(!range.empty() && ch === 0);
        const previous = groups.at(-1);
        if (previous && previous.last + 1 >= first) {
            previous.last = Math.max(previous.last, last);
            previous.ranges.push(range);
        } else groups.push({ first, last, ranges: [range] });
    }
    return groups;
};

const deleteLines = (editor) => {
    editor.operation(() => {
        for (const { first, last } of lineGroups(editor).reverse()) {
            if (last < editor.lastLine()) {
                editor.replaceRange('', Pos(first, 0), Pos(last + 1, 0), '+delete');
            } else {
                const start = first > editor.firstLine() ? Pos(first - 1, editor.getLine(first - 1).length) : Pos(first, 0);
                editor.replaceRange('', start, Pos(last, editor.getLine(last).length), '+delete');
            }
        }
    });
};

const moveLines = (editor, direction) => {
    if (editor.isReadOnly()) return;
    const oldAnchor = editor.getCursor('anchor');
    const oldHead = editor.getCursor('head');
    const selections = [];
    let primary;
    editor.operation(() => {
        for (const { first, last, ranges } of lineGroups(editor)) {
            const neighbor = direction < 0 ? first - 1 : last + 1;
            const movable = neighbor >= editor.firstLine() && neighbor <= editor.lastLine();
            if (movable) {
                const start = Math.min(first, neighbor);
                const end = Math.max(last, neighbor);
                const lines = editor.getRange(Pos(first, 0), Pos(last, editor.getLine(last).length), false);
                if (direction < 0) lines.push(editor.getLine(neighbor));
                else lines.unshift(editor.getLine(neighbor));
                editor.replaceRange(lines, Pos(start, 0), Pos(end, editor.getLine(end).length), '+move');
            }
            const shift = ({ line, ch }) => {
                const target = line + (movable ? direction : 0);
                return target > editor.lastLine() ? Pos(editor.lastLine(), editor.getLine(editor.lastLine()).length) :
                    Pos(target, ch);
            };
            for (const { anchor, head } of ranges) {
                if (cmpPos(anchor, oldAnchor) === 0 && cmpPos(head, oldHead) === 0) primary = selections.length;
                selections.push({ anchor: shift(anchor), head: shift(head) });
            }
        }
        editor.setSelections(selections, primary);
    });
};

const duplicate = (editor) => {
    const lines = new Set();
    editor.operation(() => {
        for (const range of editor.listSelections().slice().reverse()) {
            const from = range.from();
            if (!range.empty()) {
                editor.replaceRange(editor.getRange(from, range.to(), false), from, null, '+duplicate');
            } else if (!lines.has(from.line)) {
                lines.add(from.line);
                editor.replaceRange([editor.getLine(from.line), ''], Pos(from.line, 0), null, '+duplicate');
            }
        }
    });
};

const parentBlock = (editor, range) => {
    const from = range.from();
    const to = range.to();
    const extendsRange = (start, end) => cmpPos(start, from) <= 0 && cmpPos(end, to) >= 0 &&
        (cmpPos(start, from) < 0 || cmpPos(end, to) > 0);
    const blocks = [];
    const addBlock = (anchor, head) => {
        if (extendsRange(anchor, head)) blocks.push({ anchor, head });
    };

    const onOpening = range.empty() && /[\[({]/.test(editor.getLine(from.line).charAt(from.ch));
    let opening = editor.scanForBracket(onOpening ? Pos(from.line, from.ch + 1) : from, -1);
    while (opening) {
        const { pos } = opening;
        const closing = editor.findMatchingBracket(pos, { strict: true, afterCursor: true, maxScanLines: 1000 });
        if (closing?.match && closing.forward) {
            addBlock(Pos(pos.line, pos.ch + 1), closing.to);
            addBlock(pos, Pos(closing.to.line, closing.to.ch + 1));
            if (blocks.length) break;
        }
        opening = editor.scanForBracket(pos, -1);
    }

    if (['python', 'yaml'].includes(editor.getMode().name)) {
        for (let line = from.line; line >= Math.max(editor.firstLine(), from.line - 1000); line--) {
            const fold = CodeMirror.fold.indent(editor, Pos(line, 0));
            if (!fold || cmpPos(fold.to, to) < 0) continue;
            const count = blocks.length;
            addBlock(Pos(line + 1, 0), fold.to);
            addBlock(Pos(line, 0), fold.to);
            if (blocks.length > count) break;
        }
    }

    const line = editor.getLine(from.line);
    addBlock(Pos(from.line, line.search(/\S|$/)), Pos(from.line, line.length));
    const length = ({ anchor, head }) => editor.indexFromPos(head) - editor.indexFromPos(anchor);
    return blocks.sort((a, b) => length(a) - length(b))[0] ?? {
        anchor: Pos(editor.firstLine(), 0),
        head: Pos(editor.lastLine(), editor.getLine(editor.lastLine()).length),
    };
};

export const createFileEditor = (textarea) => {
    const theme = () => isDark() ? 'darcula' : 'default';
    const editor = CodeMirror.fromTextArea(textarea, {
        lineNumbers: true,
        lineWrapping: false,
        inputStyle: 'contenteditable',
        matchBrackets: true,
        mode: 'shell',
        theme: theme(),
    });
    // Each line picks its own base direction, so RTL lines render right-to-left.
    editor.on('renderLine', (cm, line, element) => { element.dir = 'auto'; });
    const input = editor.getInputField();
    input.setAttribute('aria-label', 'File editor');
    input.setAttribute('role', 'textbox');
    input.setAttribute('aria-multiline', 'true');

    const wrapper = document.createElement('div');
    wrapper.className = 'source-editor';
    const code = editor.getWrapperElement();
    code.before(wrapper);
    wrapper.append(code);
    const search = mountEditorSearch(editor, wrapper);
    editor.clearSearch = search.clear;
    const openFind = () => search.open(false);
    const openReplace = () => search.open(true);
    editor.setOption('extraKeys', {
        'Shift-Delete': deleteLines,
        'Ctrl-Alt-Up': (cm) => moveLines(cm, -1),
        'Ctrl-Alt-Down': (cm) => moveLines(cm, 1),
        'Ctrl-D': duplicate,
        'Ctrl-W': (cm) => cm.setSelections(cm.listSelections().map((range) => parentBlock(cm, range))),
        'Ctrl-F': openFind,
        'Cmd-F': openFind,
        'Ctrl-R': openReplace,
        'Cmd-R': openReplace,
        'Esc': () => search.close() || CodeMirror.Pass,
    });

    const updateTheme = () => editor.setOption('theme', theme());
    const updateFont = () => editor.refresh();
    document.addEventListener('themechange', updateTheme);
    document.addEventListener('editorfontchange', updateFont);
    const toTextArea = editor.toTextArea.bind(editor);
    editor.toTextArea = () => {
        document.removeEventListener('themechange', updateTheme);
        document.removeEventListener('editorfontchange', updateFont);
        toTextArea();
        wrapper.remove();
    };
    return editor;
};
