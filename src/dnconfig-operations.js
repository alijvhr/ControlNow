/* Contract: detect dnconfig on the connected host and execute its supported GUI operations. */
const findExecutable = 'tool=/usr/local/bin/dnconfig; if [ ! -x "$tool" ]; then tool=$(command -v dnconfig); fi; [ -n "$tool" ] && [ -x "$tool" ]';
export const dnconfigRepository = /^config-[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
export const dnconfigSetup = `if ${findExecutable}; then if [ "$(id -u)" -eq 0 ]; then "$tool"; else sudo -- "$tool"; fi; else echo 'dnconfig is unavailable on this server.'; fi`;

export async function dnconfigOperation(profile, body, command) {
    const action = body.action.slice('dnconfig.'.length);
    if (action === 'probe') {
        const { output } = await command(profile, `if ${findExecutable}; then printf 'installed'; fi`);
        return { available: output.trim() === 'installed' };
    }

    let args;
    const repository = body.repository;
    if ((action === 'install' || (action === 'sync' && repository !== undefined))
        && (typeof repository !== 'string' || !dnconfigRepository.test(repository))) {
        throw Object.assign(new Error('Choose a valid config repository.'), { statusCode: 400 });
    }
    if (['status', 'list', 'pull', 'sync', 'install', 'self-update'].includes(action)) {
        args = action;
        if (repository && ['install', 'sync'].includes(action)) args += ` '${repository}'`;
    } else {
        throw Object.assign(new Error('Unknown dnconfig action.'), { statusCode: 400 });
    }

    const script = `${findExecutable} || { echo 'dnconfig is unavailable on this server.' >&2; exit 127; };
        if [ "$(id -u)" -eq 0 ]; then exec "$tool" ${args}; fi
        exec sudo -n -- "$tool" ${args}`;
    return command(profile, script, 120000);
}
