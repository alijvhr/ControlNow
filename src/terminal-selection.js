/* Contract: allow touch users to select terminal output by holding and dragging. */
export const bindTouchSelection = (terminal, element) => {
    let timer;
    let start;
    let anchor;
    let selecting = false;
    const point = (touch) => {
        const screen = element.querySelector('.xterm-screen');
        if (!screen) return null;
        const rect = screen.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        const column = Math.max(0, Math.min(terminal.cols - 1, Math.floor((touch.clientX - rect.left) * terminal.cols / rect.width)));
        const row = Math.max(0, Math.min(terminal.rows - 1, Math.floor((touch.clientY - rect.top) * terminal.rows / rect.height)));
        return (terminal.buffer.active.viewportY + row) * terminal.cols + column;
    };
    const select = (end) => {
        const first = Math.min(anchor, end);
        const last = Math.max(anchor, end);
        terminal.select(first % terminal.cols, Math.floor(first / terminal.cols), last - first + 1);
    };
    const onStart = (event) => {
        clearTimeout(timer);
        selecting = false;
        start = null;
        if (event.pointerType !== 'touch' || !event.isPrimary) return;
        start = event;
        anchor = point(event);
        if (anchor == null) return;
        timer = setTimeout(() => {
            selecting = true;
            select(anchor);
        }, 500);
    };
    const onMove = (event) => {
        if (event.pointerId !== start?.pointerId) return;
        if (selecting) {
            const end = point(event);
            if (end != null) select(end);
        } else if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 10) {
            clearTimeout(timer);
        }
    };
    const onEnd = (event) => {
        if (event.pointerId !== start?.pointerId) return;
        clearTimeout(timer);
        start = null;
        if (event.type === 'pointercancel') selecting = false;
    };
    const stopTouchDefault = (event) => {
        if (!selecting) return;
        event.preventDefault();
        event.stopPropagation();
    };
    // xterm handles touch scrolling. Suppress that handler only during a selection gesture.
    element.addEventListener('pointerdown', onStart);
    element.addEventListener('pointermove', onMove);
    element.addEventListener('pointerup', onEnd);
    element.addEventListener('pointercancel', onEnd);
    element.addEventListener('touchmove', stopTouchDefault, { capture: true, passive: false });
    element.addEventListener('touchend', stopTouchDefault, { capture: true, passive: false });
    element.addEventListener('contextmenu', stopTouchDefault, true);
    return () => {
        clearTimeout(timer);
        element.removeEventListener('pointerdown', onStart);
        element.removeEventListener('pointermove', onMove);
        element.removeEventListener('pointerup', onEnd);
        element.removeEventListener('pointercancel', onEnd);
        element.removeEventListener('touchmove', stopTouchDefault, true);
        element.removeEventListener('touchend', stopTouchDefault, true);
        element.removeEventListener('contextmenu', stopTouchDefault, true);
    };
};
