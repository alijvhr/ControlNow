/* Contract: ControlNow's file editor: the shared @alijvhr/ide-editor with ControlNow's languages, theme, font and settings. */
import { EditorView } from '@codemirror/view';
import { createEditor, languageFor } from '@alijvhr/ide-editor';
import '@alijvhr/ide-editor/style.css';
import { isDark } from './ui.js';
import './editor-font.js';
import './file-editor.css';

/** A file name the shared package reads as ControlNow's language for `path`: config files default to shell. */
export const editorMode = (path) => {
    const name = path.split('/').pop().toLowerCase();
    if (name.includes('dockerfile')) return 'Dockerfile';
    if (name.includes('nginx')) return 'nginx.conf';
    return languageFor(name).id === 'text' ? 'file.sh' : name;
};

export const createFileEditor = (parent, { onChange, extensions = [] } = {}) => {
    const editor = createEditor({
        parent,
        path: 'file.sh',
        onChange,
        // Config files on a server: no completion popup or bracket closing.
        config: () => ({ dark: isDark(), indentSize: 2, assist: false }),
        extensions: [EditorView.contentAttributes.of({ 'aria-label': 'File editor' }), extensions],
    });
    document.addEventListener('themechange', editor.reconfigure);
    document.addEventListener('editorfontchange', () => editor.view.requestMeasure());
    return editor;
};
