/* Contract: manage SSH files on the connected host, without sending private keys to the client. */
const fail = (message) => Object.assign(new Error(message), { statusCode: 400 });
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const userName = (value) => {
    if (typeof value !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}$/.test(value)) throw fail('Invalid user name.');
    return value;
};
const content = (value) => {
    if (typeof value !== 'string' || value.length > 1048576 || value.includes('\0')) throw fail('Invalid file contents.');
    return value;
};
const hash = (value) => {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw fail('Invalid file revision.');
    return value;
};
const asUser = (name, script) => `runuser -u ${quote(userName(name))} -- sh -c ${quote(script)}`;
const userDir = `set -e
    home=$(getent passwd "$(id -un)" | cut -d: -f6)
    [ -n "$home" ] && [ -d "$home" ] || { echo 'Home directory not found.' >&2; exit 1; }
    cd -- "$home"
    [ ! -L .ssh ] || { echo 'The .ssh directory is a symlink.' >&2; exit 1; };`;
const regularFile = (path) => `[ ! -L ${path} ] && { [ ! -e ${path} ] || [ -f ${path} ]; } ||
    { echo 'Expected a regular file.' >&2; exit 1; }`;
// Keep the final newline through transports that trim trailing whitespace.
const read = (path) => `set -e
    ${regularFile(path)}
    if [ -f ${path} ]; then
        sha256sum ${path} | cut -d' ' -f1
        cat ${path}
    else
        printf '' | sha256sum | cut -d' ' -f1
    fi
    printf '\\036'`;
const parse = (output) => {
    const end = output.lastIndexOf('\x1e');
    const newline = output.indexOf('\n');
    if (end < 0 || newline < 0 || !/^[a-f0-9]{64}$/.test(output.slice(0, newline))) throw new Error('Could not read SSH file.');
    return { hash: output.slice(0, newline), content: output.slice(newline + 1, end) };
};
const write = (path, revision, validation = ':', permissions = 'chmod 600 "$tmp"') => `set -e
    ${regularFile(path)}
    tmp=$(mktemp ${path}.XXXXXX)
    trap 'rm -f "$tmp"' EXIT HUP INT TERM
    cat > "$tmp"
    ${validation}
    ${permissions}
    current=$(if [ -f ${path} ]; then sha256sum ${path}; else printf '' | sha256sum; fi)
    [ "\${current%% *}" = ${quote(hash(revision))} ] ||
        { echo 'File changed since it was opened. Reload and try again.' >&2; exit 1; }
    mv -fT -- "$tmp" ${path}`;

export const sshHostOperation = async (profile, body, command) => {
    const run = async (script, input) => command(profile, script, 60000, input);
    switch (body.action) {
        case 'ssh-host.keys-read':
            return parse((await run(asUser(body.name, `${userDir} ${read('.ssh/authorized_keys')}`))).output);
        case 'ssh-host.keys-write': {
            const script = `${userDir} umask 077; mkdir -p .ssh; ${write('.ssh/authorized_keys', body.hash)}`;
            await run(asUser(body.name, script), content(body.content));
            return { ok: true };
        }
        case 'ssh-host.generate': {
            if (typeof body.filename !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(body.filename) || body.filename.endsWith('.pub')) throw fail('Invalid key filename.');
            const path = `.ssh/${body.filename}`;
            const passphrase = body.passphrase ?? '';
            if (typeof passphrase !== 'string' || /[\r\n\0]/.test(passphrase) || passphrase.length > 1024) {
                throw fail('Enter a single-line passphrase of up to 1024 characters.');
            }
            // Generate in a private directory, then link without replacing existing files.
            const script = `${userDir}
                umask 077
                mkdir -p .ssh
                dir=$(mktemp -d .ssh/.key.XXXXXX)
                trap 'rm -f "$dir/key" "$dir/key.pub"; rmdir "$dir"' EXIT
                ssh-keygen -q -t ed25519 -f "$dir/key"
                ln -T "$dir/key" ${quote(path)} || exit 1
                ln -T "$dir/key.pub" ${quote(path + '.pub')} || { rm -f ${quote(path)}; exit 1; }`;
            await run(asUser(body.name, script), `${passphrase}\n${passphrase}\n`);
            return { ok: true };
        }
        case 'ssh-host.config-read':
            return parse((await run(`[ -f /etc/ssh/sshd_config ] || { echo 'SSHD configuration not found.' >&2; exit 1; }; ${read('/etc/ssh/sshd_config')}`)).output);
        case 'ssh-host.config-write':
            await run(write('/etc/ssh/sshd_config', body.hash, 'sshd -t -f "$tmp"', 'chmod --reference=/etc/ssh/sshd_config "$tmp"; chown --reference=/etc/ssh/sshd_config "$tmp"'), content(body.content));
            return { ok: true };
        default: throw fail('Unknown SSH operation.');
    }
};
