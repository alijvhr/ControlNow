/* Contract: touch users select terminal output by holding and dragging, adjust it with start/end handles, copy it from a floating
   Copy button, and drag to scroll full-screen apps. */
// Pixel box of a selection edge, or null when its row is outside the viewport; `end` is exclusive, so it sits at the right of the last cell.
export const handleBox = (edge, viewportY, rows, cell) => {
    const row = edge.y - viewportY;
    if (row < 0 || row >= rows) return null;
    return { left: edge.x * cell.width, top: (row + 1) * cell.height, row };
};
export const bindTouchSelection = (terminal, element, copy) => {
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
    const doc = element.ownerDocument;
    const ui = doc.createElement('div');
    const handles = ['start', 'end'].map((name) => {
        const node = doc.createElement('div');
        node.className = `term-handle term-handle-${name}`;
        return node;
    });
    const action = doc.createElement('button');
    action.type = 'button';
    action.className = 'term-copy';
    action.textContent = 'Copy';
    ui.className = 'term-selection-ui';
    ui.hidden = true;
    ui.append(...handles, action);
    element.append(ui);
    const render = () => {
        const rect = screen()?.getBoundingClientRect();
        const bounds = element.getBoundingClientRect?.();
        const position = terminal.hasSelection() ? terminal.getSelectionPosition() : null;
        ui.hidden = true;
        if (!position || !rect?.width || !rect.height) return;
        const cell = { width: rect.width / terminal.cols, height: rect.height / terminal.rows };
        const boxes = [position.start, position.end].map((edge) => handleBox(edge, terminal.buffer.active.viewportY, terminal.rows, cell));
        const dx = rect.left - (bounds?.left ?? 0);
        const dy = rect.top - (bounds?.top ?? 0);
        handles.forEach((node, i) => {
            node.hidden = !boxes[i];
            if (boxes[i]) node.style.transform = `translate(${boxes[i].left + dx}px, ${boxes[i].top + dy}px)`;
        });
        // Prefer above the first visible edge; fall back below it when that would leave the screen.
        const edge = boxes[0] ?? boxes[1];
        action.hidden = !edge;
        if (edge) {
            const top = edge.top - cell.height - 40;
            action.style.transform = `translate(${Math.max(0, edge.left + dx)}px, ${top + dy < 0 ? edge.top + dy + 24 : top + dy}px)`;
        }
        ui.hidden = false;
    };
    // Dragging a handle moves one end while the other stays put.
    let moving = null;
    handles.forEach((node, i) => {
        node.addEventListener('touchstart', (event) => {
            stop(event);
            const position = terminal.getSelectionPosition();
            const first = position.start.y * terminal.cols + position.start.x;
            const last = position.end.y * terminal.cols + position.end.x - 1;
            moving = true;
            anchor = i ? first : last;
        }, { passive: false });
        node.addEventListener('touchmove', (event) => {
            stop(event);
            if (!moving) return;
            const touch = event.touches[0];
            const end = point({ clientX: touch.clientX, clientY: touch.clientY - screen().getBoundingClientRect().height / terminal.rows });
            if (end != null) select(end);
        }, { passive: false });
        const done = (event) => {
            stop(event);
            moving = null;
        };
        node.addEventListener('touchend', done, { passive: false });
        node.addEventListener('touchcancel', done, { passive: false });
    });
    action.addEventListener('click', () => {
        copy?.();
        terminal.clearSelection();
    });
    const subscriptions = [terminal.onSelectionChange(render), terminal.onScroll(render), terminal.onResize(render)];
    const onStart = (event) => {
        if (ui.contains(event.target)) return;
        // Tapping elsewhere dismisses the selection and its handles.
        if (terminal.hasSelection()) terminal.clearSelection();
        clearTimeout(timer);
        selecting = false;
        start = event.touches.length === 1 ? event.touches[0] : null;
        if (!start) return;
        lastY = start.clientY;
        anchor = point(start);
        if (anchor != null) timer = setTimeout(begin, 400);
    };
    const onMove = (event) => {
        if (ui.contains(event.target) || !start) return;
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
        if (ui.contains(event.target)) return;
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
        subscriptions.forEach((subscription) => subscription.dispose());
        ui.remove();
        listeners.forEach(([name, listener]) => element.removeEventListener(name, listener, { capture: true }));
    };
};
