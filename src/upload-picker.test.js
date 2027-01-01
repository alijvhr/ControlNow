import test from 'node:test';
import assert from 'node:assert/strict';
import { mountUploadPicker } from './upload-picker.js';

test('multi-select keeps every file until the next open and accepts input or change once', () => {
    const picker = new EventTarget();
    picker.click = () => assert.equal(picker.value, '');
    const batches = [];
    const open = mountUploadPicker(picker, (files, target) => batches.push([files, target]));
    const files = [new File(['a'], 'first'), new File(['b'], 'second')];
    for (const events of [['input', 'change'], ['change'], ['input']]) {
        open('/dest');
        picker.value = 'first';
        picker.files = files;
        for (const event of events) picker.dispatchEvent(new Event(event));
        assert.equal(picker.value, 'first');
    }
    open('/other');
    picker.dispatchEvent(new Event('cancel'));
    picker.dispatchEvent(new Event('change'));
    assert.deepEqual(batches, Array(3).fill([files, '/dest']));
});
