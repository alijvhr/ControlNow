/* Contract: retain the selected files while the host reads them, handling each confirmation once. */
export function mountUploadPicker(picker, upload) {
    let destination;
    const confirm = () => {
        if (!destination || !picker.files.length) return;
        const target = destination;
        destination = null;
        upload(Array.from(picker.files), target);
    };
    picker.addEventListener('input', confirm);
    picker.addEventListener('change', confirm);
    picker.addEventListener('cancel', () => { destination = null; });
    return (target) => {
        destination = target;
        // Reset before opening so selecting the same files again still fires an event.
        picker.value = '';
        picker.click();
    };
}
