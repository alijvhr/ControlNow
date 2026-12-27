/* Contract: detect dnconfig on the connected host and execute its supported GUI operations. */
import { filePath } from './file-operations.js';

const findExecutable = 'tool=/usr/local/bin/dnconfig; if [ ! -x "$tool" ]; then tool=$(command -v dnconfig); fi; [ -n "$tool" ] && [ -x "$tool" ]';
const requireExecutable = `${findExecutable} || { echo 'dnconfig is unavailable on this server.' >&2; exit 127; }`;
const releaseApi = 'https://git.alijvhr.ir/api/v1/repos/operations/config/releases/latest';
const supportsSetup = (flag) => `"$tool" --help | grep -qF -- '${flag}'`;
const bootstrap = (flag) => String.raw`
    if ! { ${findExecutable}; } || ! ${supportsSetup(flag)}; then
        command -v curl >/dev/null || { echo 'Install curl on the connected host to download dnconfig.' >&2; exit 1; }
        release=$(curl -qfsS --connect-timeout 15 --max-time 60 '${releaseApi}') || exit 1;
        path=$(printf '%s\n' "$release" | sed -nE 's|.*"(https://git\.alijvhr\.ir/operations/config/releases/download/v[0-9]+\.[0-9]+\.[0-9]+/install\.sh)".*|\1|p' | head -n 1);
        [ -n "$path" ] || { echo 'The latest dnconfig release has no install.sh asset.' >&2; exit 1; }
        tmp=$(mktemp /usr/local/bin/.dnconfig.XXXXXX) || exit 1;
        trap 'rm -f -- "$tmp"' EXIT;
        curl -qfsS --connect-timeout 15 --max-time 120 -o "$tmp" "$path" &&
            bash -n "$tmp" && chmod 0755 "$tmp" && mv -fT -- "$tmp" /usr/local/bin/dnconfig || exit 1;
        tool=/usr/local/bin/dnconfig;
        printf '%s\n' 'Installed /usr/local/bin/dnconfig.';
    fi`;
const readToken = 'IFS= read -r repository_token || { echo "Could not read the Gitea token." >&2; exit 1; };';
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const privilegedShell = (script) => `if [ "$(id -u)" -eq 0 ]; then exec /bin/sh -c ${quote(script)}; fi
    exec sudo -n -- /bin/sh -c ${quote(script)}`;

export const dnconfigRepository = /^config-[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;
/* Actions that reach Gitea and take the repository token. */
export const dnconfigAuthenticated = ['install-defaults', 'list', 'pull', 'sync', 'install', 'add', 'new', 'reset'];
export const dnconfigSetupItems = {
    systemconfiguration: { flag: '--initial-config', label: 'Initial Configuration', timeout: 900000 },
    docker: { flag: '--docker', label: 'Install Docker', timeout: 900000 },
    nginx: { flag: '--nginx', label: 'Install Nginx', timeout: 1800000 },
};

const requireSetupFlag = (flag) => `${supportsSetup(flag)} ||
    { echo 'Update dnconfig before running this setup step.' >&2; exit 1; }`;
const runSetup = (commands) => `
    log=$(mktemp) || exit 1;
    trap 'rm -f -- "$log"' EXIT;
    ( ${commands} ) >"$log" 2>&1;
    result=$?;
    tail -c 65536 -- "$log";
    exit "$result"`;
// Ciphertext of the Gitea token, one root-only file per ControlNow device; only that device's vault key decrypts it.
const tokenDir = '/var/lib/controlnow/dnconfig-tokens';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });

export async function dnconfigOperation(profile, body, command) {
    const action = body.action.slice('dnconfig.'.length);
    if (action === 'probe') {
        const { output } = await command(profile, `if ${findExecutable}; then printf 'installed'; fi`);
        return { available: output.trim() === 'installed' };
    }

    if (['token-read', 'token-save', 'token-forget'].includes(action)) {
        if (typeof body.device !== 'string' || !uuid.test(body.device)) throw invalid('Invalid ControlNow device.');
        const file = `${tokenDir}/${body.device}`;
        if (action === 'token-read') {
            const { output } = await command(profile, privilegedShell(`cat -- '${file}' 2>/dev/null || true`));
            return { sealed: output.trim() };
        }
        if (action === 'token-forget') return command(profile, privilegedShell(`rm -f -- '${file}'`));
        if (typeof body.sealed !== 'string' || !/^[A-Za-z0-9+/=]{1,4096}\.[A-Za-z0-9+/=]{1,4096}$/.test(body.sealed)) {
            throw invalid('Invalid sealed token.');
        }
        return command(profile, privilegedShell(`umask 077; mkdir -p -- '${tokenDir}' &&
            IFS= read -r sealed && printf '%s\\n' "$sealed" > '${file}.tmp' && mv -f -- '${file}.tmp' '${file}'`), undefined, `${body.sealed}\n`);
    }

    const { repository, token, item } = body;
    const authenticated = dnconfigAuthenticated.includes(action);
    if (authenticated && token !== undefined &&
        (typeof token !== 'string' || !token || token.length > 512 || /[\0\r\n]/.test(token))) {
        throw invalid('Enter a valid Gitea repository token.');
    }
    const input = authenticated && token ? `${token}\n` : undefined;
    const run = async (script, timeout) => {
        if (!input) return command(profile, script, timeout);
        const redact = (value) => value.replaceAll(token, '[redacted]');
        try {
            const result = await command(profile, script, timeout, input);
            return { ...result, output: redact(result.output) };
        } catch (error) {
            if (typeof error === 'string') throw redact(error);
            if (typeof error?.message === 'string') error.message = redact(error.message);
            throw error;
        }
    };

    if (action === 'install-defaults') {
        if (!input) throw invalid('Enter a Gitea repository token to install config-ubuntu.');
        const { flag, timeout } = dnconfigSetupItems.systemconfiguration;
        return run(privilegedShell(`
            ${readToken}
            ${bootstrap(flag)}
            ${requireSetupFlag(flag)}
            ${runSetup(`"$tool" ${flag} && CONFIG_TOKEN="$repository_token" "$tool" install config-ubuntu`)}
        `), timeout);
    }

    if (action === 'setup') {
        if (!Object.hasOwn(dnconfigSetupItems, item)) throw invalid('Choose a valid dnconfig setup item.');
        const { flag, timeout } = dnconfigSetupItems[item];
        return command(profile, privilegedShell(`
            ${requireExecutable}
            ${requireSetupFlag(flag)}
            ${runSetup(`"$tool" ${flag}`)}
        `), timeout);
    }

    if (!['status', 'list', 'pull', 'sync', 'install', 'self-update', 'show', 'add', 'discard', 'new', 'reset'].includes(action)) {
        throw invalid('Unknown dnconfig action.');
    }
    // reset: discard the given changed paths (none when the repository is clean), then sync to take Gitea's files.
    const usesPaths = ['show', 'add', 'discard', 'new'].includes(action) || (action === 'reset' && body.paths?.length > 0);
    const usesRepository = usesPaths || ['install', 'reset'].includes(action) || (action === 'sync' && repository !== undefined);
    if (usesRepository && (typeof repository !== 'string' || !dnconfigRepository.test(repository))) {
        throw invalid('Choose a valid config repository.');
    }
    let paths = [];
    if (usesPaths) {
        if (!Array.isArray(body.paths) || !body.paths.length || body.paths.length > 500) throw invalid('Choose up to 500 files.');
        paths = body.paths.map(filePath);
        if (paths.includes('/')) throw invalid('Choose files or folders below the root.');
    }
    if (['add', 'new'].includes(action) && !input) throw invalid('Enter a Gitea repository token to add files or folders.');
    if (action === 'show') {
        if (paths.length !== 1) throw invalid('Choose one file to compare.');
        // Both sides as root: the repository copy at HEAD, and the live file (empty when deleted or newly added).
        const read = (script) => command(profile, privilegedShell(`${requireExecutable}; ${script}`)).then(({ output }) => output);
        const [original, current] = await Promise.all([
            read(`"$tool" '${repository}' show ${quote(`HEAD:${paths[0].slice(1)}`)} 2>/dev/null || true`),
            read(`if [ -f ${quote(paths[0])} ]; then cat -- ${quote(paths[0])}; fi`),
        ]);
        return { path: paths[0], original, current };
    }
    const list = paths.map(quote).join(' ');
    // `<repo> discard` exists since dnconfig v1.8.0; an older one would pass it to git, so update it first.
    const discardTool = bootstrap(' discard ');
    if (action === 'discard') return run(privilegedShell(`${discardTool}
            exec "$tool" '${repository}' discard ${list}`), 120000);
    if (action === 'reset') {
        const discard = paths.length ? `"$tool" '${repository}' discard ${list} && ` : '';
        return run(privilegedShell(`${paths.length ? discardTool : requireExecutable}; ${input ? `${readToken} export CONFIG_TOKEN="$repository_token";` : ''}
            ${discard}exec "$tool" sync '${repository}'`), 120000);
    }
    const args = action === 'new' ? `new '${repository}' ${list}`
        : usesPaths ? `'${repository}' ${action} ${list}`
            : usesRepository ? `${action} '${repository}'` : action;
    const script = input
        ? privilegedShell(`${requireExecutable}; ${readToken} CONFIG_TOKEN="$repository_token" exec "$tool" ${args}`)
        : `${requireExecutable};
            if [ "$(id -u)" -eq 0 ]; then exec "$tool" ${args}; fi
            exec sudo -n -- "$tool" ${args}`;
    return run(script, 120000);
}
