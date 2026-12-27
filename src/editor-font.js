/* Contract: file editor/viewer font (family, size, line height), persisted, applied as CSS variables on <html>, changed from Settings or a two-finger pinch on the editor or viewer. */
const key = 'controlnow-editor-font';
export const fontLimits = { min: 8, max: 40 };
export const defaultFont = { family: '', size: 13, lineHeight: 1.6 };

export const normalizeFont = (value = {}) => {
    const size = Math.round(Number(value.size));
    const lineHeight = Number(value.lineHeight);
    const family = String(value.family ?? '').trim();
    return {
        // Only plain font-family syntax: the value also lands in the formatted preview's <style>.
        family: /^[\w\s,'"-]{0,200}$/.test(family) ? family : '',
        size: Number.isFinite(size) ? Math.min(fontLimits.max, Math.max(fontLimits.min, size)) : defaultFont.size,
        lineHeight: lineHeight >= 1 && lineHeight <= 3 ? lineHeight : defaultFont.lineHeight,
    };
};

const read = () => {
    try {
        return normalizeFont(JSON.parse(localStorage.getItem(key)) ?? defaultFont);
    } catch {
        return { ...defaultFont };
    }
};
let font = read();
export const editorFont = () => font;

const apply = () => {
    const style = document.documentElement.style;
    style.setProperty('--editor-font-size', `${font.size}px`);
    style.setProperty('--editor-line-height', String(font.lineHeight));
    if (font.family) style.setProperty('--editor-font', font.family);
    else style.removeProperty('--editor-font');
    document.querySelectorAll('[data-editor-font]').forEach((input) => {
        if (input !== document.activeElement) input.value = font[input.dataset.editorFont] || '';
    });
    document.querySelectorAll('[data-editor-font-size-label]').forEach((output) => { output.value = `${font.size}px`; });
    document.dispatchEvent(new CustomEvent('editorfontchange'));
};
export const setEditorFont = (value, persist = true) => {
    font = normalizeFont({ ...font, ...value });
    if (persist) {
        try {
            localStorage.setItem(key, JSON.stringify(font));
        } catch {
            // The font still applies for this session.
        }
    }
    apply();
};

if (typeof document !== 'undefined') {
    apply();
    window.addEventListener('storage', (event) => {
        if (event.key === key) { font = read(); apply(); }
    });
    document.addEventListener('change', (event) => {
        const input = event.target.closest?.('[data-editor-font]');
        if (input) setEditorFont({ [input.dataset.editorFont]: input.value });
    });
    document.addEventListener('input', (event) => {
        const input = event.target.closest?.('input[type="range"][data-editor-font]');
        if (input) setEditorFont({ [input.dataset.editorFont]: input.value }, false);
    });
    document.addEventListener('click', (event) => {
        if (event.target.closest?.('[data-editor-font-reset]')) setEditorFont(defaultFont);
    });

    let pinch = null;
    let frame = 0;
    const distance = ({ touches: [a, b] }) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    document.addEventListener('touchstart', (event) => {
        if (event.touches.length === 2 && event.target.closest?.('.source-editor, .file-preview-text')) {
            pinch = { distance: distance(event) || 1, size: font.size };
        }
    }, { passive: true });
    document.addEventListener('touchmove', (event) => {
        if (!pinch || event.touches.length !== 2) return;
        event.preventDefault();
        const size = pinch.size * distance(event) / pinch.distance;
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => setEditorFont({ size }, false));
    }, { passive: false });
    const end = (event) => {
        if (!pinch || event.touches.length >= 2) return;
        pinch = null;
        cancelAnimationFrame(frame);
        setEditorFont({});
    };
    document.addEventListener('touchend', end);
    document.addEventListener('touchcancel', end);
}
