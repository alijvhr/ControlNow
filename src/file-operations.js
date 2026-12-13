/* Contract: run fixed Linux file commands through the host operation transport. */
const fail = (message) => Object.assign(new Error(message), { statusCode: 400 });
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const parent = (path) => path.slice(0, path.lastIndexOf('/')) || '/';
const basename = (path) => path.slice(path.lastIndexOf('/') + 1);
const child = (path, name) => `${path === '/' ? '' : path}/${name}`;

export function filePath(value) {
    if (typeof value !== 'string' || !value.startsWith('/') || value.length > 4096 || /[\0\r\n]/.test(value))
        throw fail('Enter an absolute path without line breaks.');
    const path = value.replace(/\/+$/, '') || '/';
    if (path !== '/' && path.slice(1).split('/').some((part) => !part || part === '.' || part === '..'))
        throw fail('Enter a path without empty or dot segments.');
    return path;
}

const types = { D: 'directory', d: 'directory', f: 'file', l: 'symlink' };
const list = async (profile, path, command, files) => {
    // D marks directories we can seed, even when they have no children. Prune
    // inaccessible directories and never descend through child symlinks.
    const script = `cd -P -- ${quote(path)} && LC_ALL=C find . -mindepth 1 -maxdepth 2 \\( -type d -readable -executable -printf 'D%P\\0' \\) -o \\( -printf '%y%P\\0' -type d -prune \\)`;
    let output;
    try {
        ({ output } = await command(profile, script));
    } catch {
        return files(profile, { action: 'files.list', path });
    }
    const entries = [];
    const children = new Map();
    for (const record of output.split('\0')) {
        if (!record) continue;
        const [name, subentry] = record.slice(1).split('/');
        // Invalid UTF-8 is represented by the command transport as U+FFFD.
        if (/[\uFFFD\r\n]/.test(record)) continue;
        const type = types[record[0]] ?? 'other';
        if (subentry !== undefined) children.get(name)?.push({ name: subentry, type });
        else {
            entries.push({ name, type });
            if (record[0] === 'D') children.set(name, []);
        }
    }
    return { path, entries, children: Array.from(children, ([name, entries]) => ({ path: child(path, name), entries })) };
};

export async function fileOperation(profile, body, command, files) {
    const path = filePath(body.path);
    if (body.action === 'files.tree') return list(profile, path, command, files);
    if (body.action === 'files.size') {
        const target = quote(path);
        // Keep the directory total on its own filesystem. Measure mount points
        // separately and give every hard-link name its own row.
        const measure = `set -eo pipefail
path=${target}
[ ! -L "$path" ] && [ -d "$path" ] || { echo 'Select a directory.' >&2; exit 1; }
export LC_ALL=C
du -a -h -P -x --max-depth=1 --null -- "$path"
find "$path" -mindepth 1 -maxdepth 1 ! -type d -links +1 -exec du -h -P -l --null -- {} +
device=$(stat -c %d -- "$path")
find "$path" -mindepth 1 -maxdepth 1 -printf '%D\\t%p\\0' |
    while IFS= read -r -d '' entry; do
        if [[ \${entry%%$'\\t'*} != "$device" ]]; then
            child=\${entry#*$'\\t'}
            du -s -h -P -x --null -- "$child" 2>/dev/null || printf 'Unavailable\\t%s\\0' "$child"
        fi
    done`;
        const script = `bash -c ${quote(measure)}`;
        const { output } = await command(profile, script, 120000);
        const sizes = new Map();
        for (const record of output.split('\0')) {
            const tab = record.indexOf('\t');
            if (tab < 0) continue;
            const entry = record.slice(tab + 1);
            sizes.set(entry, { path: entry, size: record.slice(0, tab) });
        }
        return { sizes: [...sizes.values()] };
    }
    if (path === '/') throw fail('Select a file or directory below the root.');
    const source = quote(path);
    if (body.action === 'files.delete') return command(profile, `rm -r -- ${source}`, 120000);
    const destination = filePath(body.destination);
    if (destination === '/' || destination === path) throw fail('Choose a different destination below the root.');
    if (body.action === 'files.rename' && parent(destination) !== parent(path))
        throw fail('Rename within the same directory.');

    // Keep the destination anchored to its parent and use a no-clobber move
    // for publication. GNU mv -n can report success after skipping a target.
    const setup = `set -eu; src=${source}; cd -P -- ${quote(parent(destination))}; dst=${quote(`./${basename(destination)}`)}; conflict() { echo 'Destination already exists.' >&2; exit 1; }; if [ -e "$dst" ] || [ -L "$dst" ]; then conflict; fi;`;
    const move = 'mv -nT -- "$src" "$dst"; if [ -e "$src" ] || [ -L "$src" ]; then conflict; fi';
    if (body.action === 'files.copy') {
        const copy = `temp=$(mktemp -d -- ./.controlnow-copy.XXXXXXXX); trap 'rm -rf -- "$temp"' EXIT; cp -aT -- "$src" "$temp/item"; src="$temp/item";`;
        return command(profile, `${setup} ${copy} ${move}`, 120000);
    }
    return command(profile, `${setup} ${move}`, 120000);
}
