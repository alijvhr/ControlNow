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
        if (event.touches.length !== 1) return;
        const touch = event.touches[0];
        start = { x: touch.clientX, y: touch.clientY };
        anchor = point(touch);
        selecting = false;
        clearTimeout(timer);
        if (anchor == null) return;
        timer = setTimeout(() => {
            selecting = true;
            select(anchor);
        }, 500);
    };
    const onMove = (event) => {
        if (!start || event.touches.length !== 1) return;
        const touch = event.touches[0];
        if (selecting) {
            const end = point(touch);
            if (end != null) select(end);
            event.preventDefault();
        } else if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) {
            clearTimeout(timer);
        }
    };
    const onEnd = (event) => {
        clearTimeout(timer);
        if (selecting) event.preventDefault();
        start = null;
        selecting = false;
    };
    const onContextMenu = (event) => {
        if (selecting) event.preventDefault();
    };
    element.addEventListener('touchstart', onStart, { passive: true });
    element.addEventListener('touchmove', onMove, { passive: false });
    element.addEventListener('touchend', onEnd, { passive: false });
    element.addEventListener('touchcancel', onEnd);
    element.addEventListener('contextmenu', onContextMenu);
    return () => {
        clearTimeout(timer);
        element.removeEventListener('touchstart', onStart);
        element.removeEventListener('touchmove', onMove);
        element.removeEventListener('touchend', onEnd);
        element.removeEventListener('touchcancel', onEnd);
        element.removeEventListener('contextmenu', onContextMenu);
    };
};
