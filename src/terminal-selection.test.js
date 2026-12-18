import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindTouchSelection } from './terminal-selection.js';

globalThis.WheelEvent ??= class { constructor(type, init) { Object.assign(this, { type }, init); } };

const setup = (bufferType = 'normal') => {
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
    };
    const selections = [];
    const terminal = { cols: 10, rows: 2, buffer: { active: { viewportY: 5, type: bufferType } }, select: (...args) => selections.push(args) };
    const unbind = bindTouchSelection(terminal, element);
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
    return { selections, wheels, send, unbind, listeners };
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
