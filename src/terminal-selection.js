/* Contract: touch users select terminal output by holding and dragging, and drag to scroll full-screen apps. */
export const bindTouchSelection = (terminal, element) => {
    let timer;
    let start;
    let anchor;
    let lastY;
    let selecting = false;
    const screen = () => element.querySelector('.xterm-screen');
    const point = (touch) => {
        const rect = screen()?.getBoundingClientRect();
        if (!rect?.width || !rect.height) return null;
        const column = Math.max(0, Math.min(terminal.cols - 1, Math.floor((touch.clientX - rect.left) * terminal.cols / rect.width)));
        const row = Math.max(0, Math.min(terminal.rows - 1, Math.floor((touch.clientY - rect.top) * terminal.rows / rect.height)));
        return (terminal.buffer.active.viewportY + row) * terminal.cols + column;
    };
    const select = (end) => {
        const first = Math.min(anchor, end);
        const last = Math.max(anchor, end);
        terminal.select(first % terminal.cols, Math.floor(first / terminal.cols), last - first + 1);
    };
    const begin = () => {
        clearTimeout(timer);
        selecting = true;
        select(anchor);
    };
    const stop = (event) => {
        event.preventDefault();
        event.stopPropagation();
    };
    // Full-screen apps such as tmux have no scrollback; replay the drag as wheel steps xterm forwards to them.
    const scroll = (touch) => {
        const target = screen();
        const rowHeight = target?.getBoundingClientRect().height / terminal.rows;
        if (!rowHeight) return;
        const rows = Math.trunc((lastY - touch.clientY) / rowHeight);
        lastY -= rows * rowHeight;
        for (let i = 0; i < Math.abs(rows); i++) {
            target.dispatchEvent(new WheelEvent('wheel', {
                deltaY: Math.sign(rows), deltaMode: 1, clientX: touch.clientX, clientY: touch.clientY,
                bubbles: true, cancelable: true,
            }));
        }
    };
    const onStart = (event) => {
        clearTimeout(timer);
        selecting = false;
        start = event.touches.length === 1 ? event.touches[0] : null;
        if (!start) return;
        lastY = start.clientY;
        anchor = point(start);
        if (anchor != null) timer = setTimeout(begin, 400);
    };
    const onMove = (event) => {
        if (!start) return;
        const touch = event.touches[0];
        if (selecting) {
            stop(event);
            const end = point(touch);
            if (end != null) select(end);
            return;
        }
        if (Math.hypot(touch.clientX - start.clientX, touch.clientY - start.clientY) > 10) clearTimeout(timer);
        if (terminal.buffer.active.type !== 'alternate') return;
        stop(event);
        scroll(touch);
    };
    const onEnd = (event) => {
        clearTimeout(timer);
        start = null;
        // Stop the emulated mouse events that would clear the new selection.
        if (selecting) stop(event);
    };
    const onContextMenu = (event) => {
        if (!start && !selecting) return;
        // Android's long press fires before our timer; take it over instead of the native menu.
        stop(event);
        if (!selecting && anchor != null) begin();
    };
    const listeners = [
        ['touchstart', onStart],
        ['touchmove', onMove],
        ['touchend', onEnd],
        ['touchcancel', onEnd],
        ['contextmenu', onContextMenu],
    ];
    listeners.forEach(([name, listener]) => element.addEventListener(name, listener, { capture: true, passive: false }));
    return () => {
        clearTimeout(timer);
        listeners.forEach(([name, listener]) => element.removeEventListener(name, listener, { capture: true }));
    };
};
