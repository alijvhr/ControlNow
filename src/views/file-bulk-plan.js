/* Contract: prepare a no-overwrite rename plan before any file is changed. */
export function planFileRenames(names, directoryNames, pattern, replacement, flags) {
    const expression = new RegExp(pattern, flags);
    const occupied = new Set(directoryNames);
    const destinations = new Set();
    const changes = [];
    const encoder = new TextEncoder();
    for (const name of names) {
        const next = name.replace(expression, replacement);
        if (next === name) continue;
        if (!next || next === '.' || next === '..' || /[/\0\r\n]/.test(next) || encoder.encode(next).length > 255)
            throw new Error(`Invalid new name for ${name}.`);
        if (occupied.has(next) || destinations.has(next)) throw new Error(`Destination already exists in this rename plan: ${next}.`);
        destinations.add(next);
        changes.push({ name, next });
    }
    return changes;
}
