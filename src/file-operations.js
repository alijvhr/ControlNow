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
// ls -h style: 1024 steps, rounded up, one decimal below 10 (e.g. 4.0K, 12K).
export const humanSize = (bytes) => {
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < 4) { value /= 1024; unit++; }
    if (!unit) return String(bytes);
    return `${value < 10 ? (Math.ceil(value * 10) / 10).toFixed(1) : Math.ceil(value)}${'KMGT'[unit - 1]}`;
};
const list = async (profile, path, command) => {
    // Records are "<type><bytes>\t<name>\0" so any name (spaces, quotes, tabs) is
    // unambiguous; sizes match ls -l. D marks directories we can seed, even when
    // empty. Prune inaccessible directories and never descend through symlinks.
    const script = `cd -P -- ${quote(path)} && LC_ALL=C find . -mindepth 1 -maxdepth 2 \\( -type d -readable -executable -printf 'D%s\\t%P\\0' \\) -o \\( -printf '%y%s\\t%P\\0' -type d -prune \\)`;
    const { output } = await command(profile, script);
    const entries = [];
    const children = new Map();
    for (const record of output.split('\0')) {
        if (!record) continue;
        // Invalid UTF-8 is represented by the command transport as U+FFFD.
        if (/[\uFFFD\r\n]/.test(record)) continue;
        const tab = record.indexOf('\t');
        const size = humanSize(Number(record.slice(1, tab)));
        const [name, subentry] = record.slice(tab + 1).split('/');
        const type = types[record[0]] ?? 'other';
        if (subentry !== undefined) children.get(name)?.push({ name: subentry, type, size });
        else {
            entries.push({ name, type, size });
            if (record[0] === 'D') children.set(name, []);
        }
    }
    return { path, entries, children: Array.from(children, ([name, entries]) => ({ path: child(path, name), entries })) };
};

export async function fileOperation(profile, body, command) {
    const path = filePath(body.path);
    if (body.action === 'files.tree') return list(profile, path, command);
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
    if (body.action === 'files.mkdir') {
        const name = body.name;
        if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[/\0\r\n]/.test(name) || name.length > 255)
            throw fail('Enter a directory name without slashes or line breaks.');
        // Plain mkdir fails when the name exists, which is the error we want.
        return command(profile, `mkdir -- ${quote(child(path, name))}`);
    }
    if (path === '/') throw fail('Select a file or directory below the root.');
    const source = quote(path);
    if (body.action === 'files.mode' || body.action === 'files.chmod') {
        const guard = `[ ! -L ${source} ] && { [ -f ${source} ] || [ -d ${source} ]; } || { echo 'Select a regular file or directory.' >&2; exit 1; }`;
        if (body.action === 'files.mode') {
            const { output } = await command(profile, `${guard}; stat -c %a -- ${source}`);
            return { mode: output.trim().padStart(3, '0') };
        }
        const { mode } = body;
        if (typeof mode !== 'string' || !/^[0-7]{3,4}$/.test(mode))
            throw fail('Enter three or four octal permission digits, such as 644 or 1777.');
        // Explicitly set the special bits on directories too.
        return command(profile, `${guard}; chmod -- 0${mode.padStart(4, '0')} ${source}`);
    }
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
