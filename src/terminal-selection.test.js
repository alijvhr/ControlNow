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
    const touch = (x, y) => ({ clientX: x, clientY: y });
    const send = (name, touches) => {
        let prevented = false;
        listeners.get(name)({ touches, preventDefault: () => { prevented = true; } });
        return prevented;
    };
    return { selections, send, touch, unbind, listeners };
};

test('holding and dragging selects buffer cells in either direction', async () => {
    const { selections, send, touch, unbind, listeners } = setup();
    send('touchstart', [touch(45, 15)]);
    await new Promise((resolve) => setTimeout(resolve, 550));
    assert.deepEqual(selections.at(-1), [4, 6, 1]);
    assert.equal(send('touchmove', [touch(15, 5)]), true);
    assert.deepEqual(selections.at(-1), [1, 5, 14]);
    assert.equal(send('touchend', []), true);
    unbind();
    assert.equal(listeners.size, 0);
});

test('scrolling before the hold leaves selection untouched', async () => {
    const { selections, send, touch, unbind } = setup();
    send('touchstart', [touch(5, 5)]);
    assert.equal(send('touchmove', [touch(30, 5)]), false);
    await new Promise((resolve) => setTimeout(resolve, 550));
    assert.deepEqual(selections, []);
    unbind();
});
