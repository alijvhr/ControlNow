import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindTouchSelection } from './terminal-selection.js';

const setup = () => {
    const listeners = new Map();
    const element = {
        querySelector: () => ({ getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 }) }),
        addEventListener: (name, listener) => listeners.set(name, listener),
        removeEventListener: (name) => listeners.delete(name),
    };
    const selections = [];
    const terminal = { cols: 10, rows: 2, buffer: { active: { viewportY: 5 } }, select: (...args) => selections.push(args) };
    const unbind = bindTouchSelection(terminal, element);
    const send = (name, x, y) => {
        let prevented = false;
        listeners.get(name)({
            type: name, pointerType: 'touch', pointerId: 1, isPrimary: true, clientX: x, clientY: y,
            preventDefault: () => { prevented = true; },
            stopPropagation() {},
        });
        return prevented;
    };
    return { selections, send, unbind, listeners };
};

test('holding and dragging selects buffer cells in either direction', async () => {
    const { selections, send, unbind, listeners } = setup();
    send('pointerdown', 45, 15);
    await new Promise((resolve) => setTimeout(resolve, 550));
    assert.deepEqual(selections.at(-1), [4, 6, 1]);
    send('pointermove', 15, 5);
    assert.equal(send('touchmove'), true);
    assert.deepEqual(selections.at(-1), [1, 5, 14]);
    send('pointerup');
    assert.equal(send('touchend'), true);
    unbind();
    assert.equal(listeners.size, 0);
});

test('scrolling before the hold leaves selection untouched', async () => {
    const { selections, send, unbind } = setup();
    send('pointerdown', 5, 5);
    send('pointermove', 30, 5);
    assert.equal(send('touchmove'), false);
    await new Promise((resolve) => setTimeout(resolve, 550));
    assert.deepEqual(selections, []);
    unbind();
});
