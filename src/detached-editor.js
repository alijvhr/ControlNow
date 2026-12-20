/* Contract: load and save one detached document through its owning ControlNow window. */
import './style.css';
import './detached-editor.css';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { createFileEditor, editorMode } from './file-editor.js';
import { connectDetachedEditor } from './detached-files.js';
import { hydrateIcons } from './icons.js';
import { confirmAction } from './ui.js';

const panel = document.querySelector('.detached-editor');
const title = document.querySelector('#editor-path');
const status = document.querySelector('[data-editor-status]');
const saveButton = document.querySelector('[data-editor-save]');
const editor = createFileEditor(document.querySelector('[data-editor-content]'));
let send;
let loading = true;
let closing = false;
let pendingContent = null;
let saveId = 0;
let savedContent = '';
let path = '';
let saveTimeout;

const sync = () => {
    const dirty = editor.getValue() !== savedContent;
    saveButton.disabled = loading || pendingContent !== null || !dirty;
    title.textContent = dirty ? `${path} •` : path;
};

const saved = (message) => {
    clearTimeout(saveTimeout);
    if (!message) savedContent = pendingContent;
    pendingContent = null;
    status.textContent = message ?? 'File saved.';
    sync();
};

const receive = ({ type, snapshot, id, message }) => {
    if (type === 'saved' && id === saveId && pendingContent !== null) saved(message);
    if (type !== 'document' || !loading) return;
    path = snapshot.path;
    savedContent = snapshot.savedContent;
    editor.setOption('mode', editorMode(path));
    editor.setOption('lineSeparator', snapshot.lineSeparator);
    editor.setValue(snapshot.content);
    editor.setHistory(snapshot.history);
    editor.setSelections(snapshot.selections, snapshot.primarySelection);
    loading = false;
    panel.hidden = false;
    status.textContent = '';
    sync();
    editor.refresh();
    editor.scrollTo(snapshot.scroll.left, snapshot.scroll.top);
    editor.focus();
    send('opened').catch((error) => { status.textContent = String(error); });
};

const save = async () => {
    if (saveButton.disabled) return;
    pendingContent = editor.getValue();
    status.textContent = 'Saving…';
    sync();
    saveTimeout = setTimeout(() => saved('No response from the main window. Check the connection before retrying.'), 90_000);
    try {
        await send('save', { id: ++saveId, content: pendingContent });
    } catch (error) {
        saved(error?.message ?? String(error));
    }
};

editor.on('change', sync);
editor.addKeyMap({ 'Ctrl-S': save, 'Cmd-S': save });
saveButton.addEventListener('click', save);
document.querySelector('[data-editor-undo]').addEventListener('click', () => {
    editor.undo();
    editor.focus();
});
hydrateIcons();
const initialize = async () => {
    const current = getCurrentWindow();
    await current.onCloseRequested(async (event) => {
        if (closing || pendingContent !== null) {
            event.preventDefault();
            return;
        }
        closing = true;
        if (editor.getValue() !== savedContent && !(await confirmAction({
            title: 'Discard unsaved changes?',
            message: path,
            confirmLabel: 'Discard',
        }))) {
            closing = false;
            event.preventDefault();
            return;
        }
    });
    send = await connectDetachedEditor(receive);
    await send('ready');
};
initialize().catch((error) => { status.textContent = error?.message ?? String(error); });
