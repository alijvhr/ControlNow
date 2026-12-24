import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindTouchSelection, handleBox } from './terminal-selection.js';

globalThis.WheelEvent ??= class { constructor(type, init) { Object.assign(this, { type }, init); } };

const fakeNode = () => {
    const listeners = new Map();
    return {
        style: {}, children: [], listeners,
        append(...nodes) { this.children.push(...nodes); },
        contains(node) { return node === this || this.children.some((child) => child.contains?.(node)); },
        addEventListener: (name, listener) => listeners.set(name, listener),
        remove() {},
    };
};
const setup = (bufferType = 'normal', copy) => {
    const listeners = new Map();
    const wheels = [];
    const screen = {
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 }),
        dispatchEvent: (event) => wheels.push(event.deltaY),
    };
    const element = {
        querySelector: () => screen,
        addEventListener: (name, listener) => listeners.set(name, listener),
        removeEventListener: (name) => listeners.delete(name),
        append: (node) => { ui = node; },
        ownerDocument: { createElement: fakeNode },
    };
    let ui;
    const selections = [];
    const changes = [];
    let position = null;
    const terminal = {
        cols: 10, rows: 2, buffer: { active: { viewportY: 5, type: bufferType } },
        select: (...args) => { selections.push(args); position = { start: { x: args[0], y: args[1] }, end: { x: args[0] + args[2], y: args[1] } }; },
        hasSelection: () => !!position,
        getSelectionPosition: () => position,
        clearSelection: () => { position = null; },
        onSelectionChange: (listener) => { changes.push(listener); return { dispose() {} }; },
        onScroll: () => ({ dispose() {} }),
        onResize: () => ({ dispose() {} }),
    };
    const unbind = bindTouchSelection(terminal, element, copy);
    const send = (name, x, y) => {
        let prevented = false;
        const touches = x == null ? [] : [{ clientX: x, clientY: y }];
        listeners.get(name)({
            type: name, touches,
            preventDefault: () => { prevented = true; },
            stopPropagation() {},
        });
        return prevented;
    };
    return { selections, wheels, send, unbind, listeners, terminal, ui: () => ui, render: () => changes.forEach((listener) => listener()) };
};

test('holding and dragging selects buffer cells in either direction', async () => {
    const { selections, send, unbind, listeners } = setup();
    send('touchstart', 45, 15);
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.deepEqual(selections.at(-1), [4, 6, 1]);
    assert.equal(send('touchmove', 15, 5), true);
    assert.deepEqual(selections.at(-1), [1, 5, 14]);
    assert.equal(send('touchend'), true);
    unbind();
    assert.equal(listeners.size, 0);
});

test('an early Android long press starts the selection instead of the native menu', () => {
    const { selections, send, unbind } = setup();
    send('touchstart', 45, 15);
    assert.equal(send('contextmenu'), true);
    assert.deepEqual(selections.at(-1), [4, 6, 1]);
    unbind();
});

test('scrolling before the hold leaves selection untouched', async () => {
    const { selections, send, unbind } = setup();
    send('touchstart', 5, 5);
    assert.equal(send('touchmove', 30, 5), false);
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.deepEqual(selections, []);
    unbind();
});

test('dragging a full-screen app sends one wheel step per row', () => {
    const { wheels, send, unbind } = setup('alternate');
    send('touchstart', 5, 15);
    assert.equal(send('touchmove', 5, -6), true);
    assert.deepEqual(wheels, [1, 1]);
    send('touchmove', 5, 15);
    assert.deepEqual(wheels, [1, 1, -1, -1]);
    unbind();
});

test('handleBox places an edge at its cell and hides rows outside the viewport', () => {
    const cell = { width: 10, height: 20 };
    assert.deepEqual(handleBox({ x: 3, y: 6 }, 5, 2, cell), { left: 30, top: 40, row: 1 });
    assert.equal(handleBox({ x: 3, y: 4 }, 5, 2, cell), null);
    assert.equal(handleBox({ x: 3, y: 7 }, 5, 2, cell), null);
});

test('dragging a handle moves one end and keeps the other', async () => {
    const { selections, send, ui, render, unbind } = setup();
    send('touchstart', 45, 15);
    await new Promise((resolve) => setTimeout(resolve, 450));
    send('touchend');
    render();
    assert.equal(ui().hidden, false);
    const [start, end] = ui().children;
    const touch = (name, x, y) => start.listeners.get(name)({ touches: [{ clientX: x, clientY: y }], preventDefault() {}, stopPropagation() {} });
    touch('touchstart', 40, 25);
    // The finger sits one row below the cell it edits.
    touch('touchmove', 15, 25);
    assert.deepEqual(selections.at(-1), [1, 6, 4]);
    assert.ok(end);
    unbind();
});

test('Copy button copies then clears; tapping elsewhere hides handles', async () => {
    let copied = 0;
    const { send, ui, terminal, render, unbind } = setup('normal', () => { copied++; });
    send('touchstart', 45, 15);
    await new Promise((resolve) => setTimeout(resolve, 450));
    send('touchend');
    ui().children.at(-1).listeners.get('click')();
    assert.equal(copied, 1);
    assert.equal(terminal.hasSelection(), false);
    render();
    assert.equal(ui().hidden, true);
    unbind();
});
