/* Contract: keyboard-accessible find and replace for one CodeMirror editor. */
const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const textIndex = (editor, position) => editor.indexFromPos(position) -
    (editor.getDoc().lineSeparator().length - 1) * (position.line - editor.firstLine());

const editorPosition = (editor, offset) => {
    if (editor.getDoc().lineSeparator().length === 1) return editor.posFromIndex(offset);
    let start = editor.firstLine();
    let end = editor.lastLine();
    while (start < end) {
        const middle = Math.ceil((start + end) / 2);
        if (textIndex(editor, { line: middle, ch: 0 }) > offset) end = middle - 1;
        else start = middle;
    }
    return { line: start, ch: offset - textIndex(editor, { line: start, ch: 0 }) };
};

export const mountEditorSearch = (editor, wrapper) => {
    const bar = document.createElement('div');
    bar.className = 'source-editor-search';
    bar.setAttribute('role', 'search');
    bar.setAttribute('aria-label', 'Find in file');
    bar.hidden = true;
    bar.innerHTML = `
        <div class="source-editor-search-row">
            <input type="text" aria-label="Find text" placeholder="Find" spellcheck="false">
            <button type="button" class="btn" data-match="case" aria-pressed="false">Match case</button>
            <button type="button" class="btn" data-match="word" aria-pressed="false">Whole word</button>
            <button type="button" class="btn" data-match="regex" aria-pressed="false">Regex</button>
            <button type="button" class="btn" data-find="previous">Previous</button>
            <button type="button" class="btn" data-find="next">Next</button>
            <button type="button" class="btn" data-find="close">Close</button>
            <output aria-live="polite"></output>
        </div>
        <div class="source-editor-search-row" data-replace-row hidden>
            <input type="text" aria-label="Replacement text" placeholder="Replace with" spellcheck="false">
            <button type="button" class="btn" data-find="replace">Replace</button>
            <button type="button" class="btn" data-find="replace-all">Replace all</button>
        </div>`;
    wrapper.prepend(bar);

    const query = bar.querySelector('[aria-label="Find text"]');
    const replacement = bar.querySelector('[aria-label="Replacement text"]');
    const replaceRow = bar.querySelector('[data-replace-row]');
    const status = bar.querySelector('output');
    const pressed = (name) => bar.querySelector(`[data-match="${name}"]`).getAttribute('aria-pressed') === 'true';
    let current = null;

    const getPattern = () => {
        query.removeAttribute('aria-invalid');
        if (!query.value) return null;
        const source = pressed('regex') ? query.value : escapePattern(query.value);
        const word = '[\\p{L}\\p{M}\\p{N}_]';
        try {
            return new RegExp(pressed('word') ? `(?<!${word})(?:${source})(?!${word})` : source,
                pressed('case') ? 'gmu' : 'gimu');
        } catch {
            query.setAttribute('aria-invalid', 'true');
            status.textContent = 'Invalid regular expression';
            return null;
        }
    };

    const selectMatch = (direction = 0, startAt = null) => {
        status.textContent = '';
        const pattern = getPattern();
        if (!pattern) return;
        const content = editor.getValue('\n');
        const start = startAt ?? textIndex(editor, editor.getCursor(direction < 0 ? 'from' : 'to'));
        let first, last, target, count = 0;
        for (const match of content.matchAll(pattern)) {
            const candidate = { index: match.index, text: match[0], number: ++count };
            first ??= candidate;
            last = candidate;
            if (direction > 0 && !target && candidate.index >= start && candidate.index !== current?.index) target = candidate;
            if (direction < 0 && candidate.index < start) target = candidate;
            if (!direction && candidate.index === current?.index) target = candidate;
        }
        if (direction) {
            current = target ?? (direction > 0 ? first : last) ?? null;
            if (current) {
                const from = editorPosition(editor, current.index);
                const to = editorPosition(editor, current.index + current.text.length);
                editor.setSelection(from, to);
                editor.scrollIntoView({ from, to }, 24);
            }
        }
        status.textContent = count ? (current ? `${current.number} of ${count}` : `${count} matches`) : 'No matches';
    };

    const replace = (all) => {
        if (editor.isReadOnly()) return;
        const pattern = getPattern();
        if (!pattern) return;
        const source = editor.getValue('\n');
        const value = pressed('regex') ? replacement.value : () => replacement.value;
        if (all) {
            const updated = source.replace(pattern, value);
            if (updated === source) return;
            const cursor = editor.getCursor();
            editor.operation(() => {
                editor.replaceRange(updated.split('\n'), editorPosition(editor, 0), editorPosition(editor, source.length), '+replace');
                editor.setCursor(cursor);
            });
            return;
        }

        const from = textIndex(editor, editor.getCursor('from'));
        const to = textIndex(editor, editor.getCursor('to'));
        if (current?.index !== from || from + current.text.length !== to) selectMatch(1);
        if (!current) return;
        const { index, text } = current;
        const sticky = new RegExp(pattern.source, pattern.flags.replace('g', 'y'));
        sticky.lastIndex = index;
        const updated = source.replace(sticky, value);
        const inserted = updated.slice(index, updated.length - (source.length - index - text.length));
        editor.replaceRange(inserted.split('\n'), editorPosition(editor, index), editorPosition(editor, index + text.length), '+replace');
        const next = index + inserted.length + Number(!text.length);
        selectMatch(1, next);
    };

    const reset = () => {
        current = null;
        if (!bar.hidden) selectMatch();
    };

    const close = () => {
        if (bar.hidden) return false;
        current = null;
        bar.hidden = true;
        editor.refresh();
        editor.focus();
        return true;
    };

    const clear = () => {
        current = null;
        query.value = '';
        query.removeAttribute('aria-invalid');
        replacement.value = '';
        status.textContent = '';
        bar.querySelectorAll('[data-match]').forEach((toggle) => toggle.setAttribute('aria-pressed', 'false'));
        if (!bar.hidden) {
            bar.hidden = true;
            editor.refresh();
        }
    };

    const open = (showReplace) => {
        const selection = editor.getSelection();
        if (bar.hidden && selection && !selection.includes('\n')) {
            query.value = pressed('regex') ? escapePattern(selection) : selection;
        }
        bar.hidden = false;
        replaceRow.hidden = !showReplace;
        reset();
        editor.refresh();
        query.focus();
        query.select();
    };

    query.addEventListener('input', reset);
    editor.on('changes', reset);
    bar.addEventListener('click', (event) => {
        const toggle = event.target.closest('[data-match]');
        if (toggle) {
            toggle.setAttribute('aria-pressed', String(toggle.getAttribute('aria-pressed') !== 'true'));
            reset();
            return;
        }
        switch (event.target.closest('[data-find]')?.dataset.find) {
        case 'previous': selectMatch(-1); break;
        case 'next': selectMatch(1); break;
        case 'replace': replace(false); break;
        case 'replace-all': replace(true); break;
        case 'close': close(); break;
        }
    });
    bar.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'Escape') close();
        else if (event.key === 'Enter' && event.target === query) selectMatch(event.shiftKey ? -1 : 1);
        else if (event.key === 'Enter' && event.target === replacement) replace(false);
        else if ((event.ctrlKey || event.metaKey) && ['f', 'r'].includes(event.key.toLowerCase())) {
            open(event.key.toLowerCase() === 'r');
        } else return;
        event.preventDefault();
        event.stopPropagation();
    });
    return { open, close, clear };
};
