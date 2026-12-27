/* Contract: display bytes from the selected host as an inert file preview. */
import { el } from './views/kit.js';
import { editorFont } from './editor-font.js';

const EDIT_LIMIT = 5 * 1024 * 1024;
// shortcut: render larger HTML and Markdown as paged source until formatting can stream.
const FORMATTED_LIMIT = 1024 * 1024;
const PAGE_LINES = 200;
const PAGE_CHARS = 128 * 1024;
const mediaTypes = {
    apng: 'image/apng', avif: 'image/avif', bmp: 'image/bmp', gif: 'image/gif',
    ico: 'image/x-icon', jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png',
    svg: 'image/svg+xml', tif: 'image/tiff', tiff: 'image/tiff', webp: 'image/webp',
    aac: 'audio/aac', flac: 'audio/flac', m4a: 'audio/mp4', mp3: 'audio/mpeg',
    oga: 'audio/ogg', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
    m4v: 'video/mp4', mov: 'video/quicktime', mp4: 'video/mp4',
    mpeg: 'video/mpeg', mpg: 'video/mpeg', ogv: 'video/ogg', webm: 'video/webm',
};

const decode = (bytes) => {
    try {
        const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        return content.includes('\0') ? null : content;
    } catch {
        return null;
    }
};

export function textPage(content, { offset = 0, line = 1 } = {}) {
    let end = offset + PAGE_CHARS;
    // Keep CRLF and surrogate pairs together where a long line spans pages.
    if (/[\uDC00-\uDFFF]/.test(content.charAt(end)) ||
        (content.charAt(end - 1) === '\r' && content.charAt(end) === '\n')) end++;
    const source = content.slice(offset, end);
    const lines = [];
    let start = 0;
    for (const match of source.matchAll(/\r\n|[\r\n]/g)) {
        lines.push(source.slice(start, match.index));
        start = match.index + match[0].length;
        if (lines.length === PAGE_LINES) {
            return { lines, next: { offset: offset + start, line: line + lines.length } };
        }
    }
    if (start < source.length || offset + start === content.length) {
        lines.push(source.slice(start));
    }
    const next = end < content.length
        ? { offset: end, line: line + lines.length - Number(start < source.length) }
        : null;
    return { lines, next };
}

const showText = (root, content) => {
    const pages = [{ offset: 0, line: 1 }];
    const text = el('div', { class: 'file-preview-text', tabindex: '0', 'aria-label': 'File contents' });
    const previous = el('button', { type: 'button', class: 'btn', text: 'Previous page' });
    const next = el('button', { type: 'button', class: 'btn', text: 'Next page' });
    const status = el('span', { 'aria-live': 'polite' });
    const pager = el('nav', { class: 'file-preview-pager', 'aria-label': 'File preview pages' }, previous, status, next);
    let index = 0;
    const show = () => {
        const cursor = pages[index];
        const page = textPage(content, cursor);
        if (page.next) pages[index + 1] = page.next;
        text.replaceChildren(...page.lines.map((value, row) =>
            el('div', { class: 'file-preview-line' },
                el('span', { 'aria-hidden': 'true', text: cursor.line + row }),
                el('bdi', { dir: 'auto', text: value })),
        ));
        text.scrollTop = 0;
        text.scrollLeft = 0;
        previous.disabled = index === 0;
        next.disabled = !page.next;
        status.textContent = `Page ${index + 1}`;
        pager.hidden = index === 0 && !page.next;
    };
    previous.addEventListener('click', () => { index--; show(); });
    next.addEventListener('click', () => { index++; show(); });
    show();
    root.replaceChildren(pager, text);
};

const showFormatted = async (root, content, markdown, active) => {
    try {
        const [purify, parser] = await Promise.all([
            import('dompurify'),
            markdown ? import('marked') : null,
        ]);
        if (!active()) return;
        const sanitized = purify.default.sanitize(parser ? parser.marked.parse(content) : content, {
            ALLOWED_TAGS: ['a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'dd', 'details',
                'div', 'dl', 'dt', 'em', 'figure', 'figcaption', 'h1', 'h2', 'h3', 'h4', 'h5',
                'h6', 'hr', 'i', 'img', 'kbd', 'li', 'ol', 'p', 'pre', 's', 'small', 'span',
                'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'],
            ALLOWED_ATTR: ['alt', 'colspan', 'dir', 'lang', 'rowspan', 'src', 'start', 'title'],
            ALLOW_DATA_ATTR: false,
            ALLOW_ARIA_ATTR: false,
            ALLOWED_URI_REGEXP: /^data:image\/(?:png|jpeg|gif|webp|avif);base64,/i,
            // Without this the strict URI regexp also strips these plain-value attributes.
            ADD_URI_SAFE_ATTR: ['colspan', 'dir', 'lang', 'rowspan', 'start'],
            RETURN_DOM_FRAGMENT: true,
        });
        // Every block picks its own base direction, so mixed RTL/LTR paragraphs each align correctly.
        sanitized.querySelectorAll(':is(p, li, dt, dd, blockquote, h1, h2, h3, h4, h5, h6, td, th, caption, figcaption, summary):not([dir])')
            .forEach((node) => node.setAttribute('dir', 'auto'));
        const html = el('div', {}, sanitized).innerHTML;
        const font = editorFont();
        const frame = el('iframe', { class: 'file-preview-frame', title: 'Formatted file', sandbox: '' });
        frame.srcdoc = `<!doctype html><meta charset="utf-8">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
            <style>
                :root { color-scheme: light dark; font: ${Math.round(font.size * 16 / 13)}px/1.5 ${font.family || 'system-ui'}; }
                body { margin: 20px; overflow-wrap: anywhere; }
                img { max-width: 100%; }
                pre { overflow: auto; }
                ul, ol { padding-inline-start: 0; }
                li { margin-inline-start: 1.5em; }
                th, td { padding: 4px 8px; border: 1px solid GrayText; }
                table { border-collapse: collapse; }
            </style>
            <body dir="auto">${html}</body>`;
        root.replaceChildren(frame);
    } catch {
        if (active()) showText(root, content);
    }
};

export function showFilePreview(root, path, buffer) {
    const bytes = new Uint8Array(buffer);
    const name = path.split('/').pop();
    const extension = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
    const mime = Object.hasOwn(mediaTypes, extension) ? mediaTypes[extension] : '';
    const pdf = /(?:^|[\r\n])%PDF-\d\.\d/.test(new TextDecoder().decode(bytes.subarray(0, 1024)));
    const content = !pdf && (!mime || mime === 'image/svg+xml') ? decode(bytes) : null;
    let active = true;
    let url = null;
    const dispose = () => {
        active = false;
        if (url) URL.revokeObjectURL(url);
        root.replaceChildren();
    };
    const download = (message) => {
        root.replaceChildren(el('div', { class: 'file-preview-fallback' },
            el('p', { text: message }),
            el('a', { class: 'btn', href: url, download: name, text: 'Download file' }),
        ));
    };

    if (pdf || mime) {
        url = URL.createObjectURL(new Blob([bytes], { type: pdf ? 'application/pdf' : mime }));
        if (pdf && !navigator.pdfViewerEnabled) {
            download('PDF preview is unavailable in this browser.');
        } else if (pdf) {
            root.replaceChildren(el('iframe', { class: 'file-preview-frame', src: url, title: 'PDF preview' }));
        } else {
            const family = mime.split('/')[0];
            const element = family === 'image'
                ? el('img', { alt: name })
                : el(family, { controls: '', preload: 'metadata' });
            element.addEventListener('error', () => {
                if (active) download('This file cannot be displayed in this browser.');
            }, { once: true });
            element.src = url;
            root.replaceChildren(el('div', { class: 'file-preview-media' }, element));
        }
    } else if (content !== null) {
        const markdown = /\.(?:md|markdown)$/i.test(name);
        if (bytes.length <= FORMATTED_LIMIT && (markdown || /\.html?$/i.test(name))) {
            root.replaceChildren(el('p', { class: 'file-preview-fallback', role: 'status', text: 'Loading preview…' }));
            showFormatted(root, content, markdown, () => active);
        } else {
            showText(root, content);
        }
    } else {
        url = URL.createObjectURL(new Blob([bytes]));
        download('No preview is available for this file.');
    }
    return { editable: content !== null && bytes.length <= EDIT_LIMIT, dispose };
}
