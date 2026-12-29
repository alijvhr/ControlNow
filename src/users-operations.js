/* Contract: list and manage Linux users and groups on the connected host; passwords travel only on stdin and hashes never leave the host. */

const NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
const PATH = /^\/[A-Za-z0-9_.+\/-]{0,254}$/;
const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

const validName = (value, label = 'user') => {
    if (typeof value !== 'string' || !NAME.test(value)) throw invalid(`Invalid ${label} name. Use lowercase letters, digits, _ or -, up to 32 characters.`);
    return value;
};
const validPath = (value, label) => {
    if (typeof value !== 'string' || !PATH.test(value)) throw invalid(`${label} must be an absolute path.`);
    return value;
};
const validGroups = (value = []) => {
    if (!Array.isArray(value)) throw invalid('Invalid group list.');
    return value.map((group) => validName(group, 'group'));
};
const passwordLine = (name, password) => {
    if (typeof password !== 'string' || !password || /[\0\r\n]/.test(password)) throw invalid('Enter a single-line password.');
    return `${name}:${password}\n`;
};
const notRoot = (name) => {
    if (name === 'root') throw invalid('The root account and group cannot be removed.');
    return name;
};

// The shadow file is readable by root only, and only the lock flag is printed. The closing @@ keeps the transport from trimming the output.
const LIST = `getent passwd || exit 1; echo @@; getent group || exit 1; echo @@; cat /etc/shells 2>/dev/null; echo; echo @@; getent shadow 2>/dev/null | awk -F: '{ print $1 ":" (substr($2, 1, 1) == "!" ? 1 : 0) }'; echo @@`;

export const parseUsers = (output) => {
    const [passwd = [], group = [], shells = [], shadow = []] = output.split(/^@@$/m).map((block) => block.split(/\r?\n/).filter(Boolean));
    const groups = group.map((line) => {
        const [name, , gid, members = ''] = line.split(':');
        return { name, gid: Number(gid), members: members.split(',').filter(Boolean) };
    });
    const locks = new Map(shadow.map((line) => line.split(':')));
    const users = passwd.map((line) => {
        const [name, , uid, gid, , home, shell] = line.split(':');
        const primary = groups.find((g) => g.gid === Number(gid))?.name ?? gid;
        return {
            name, uid: Number(uid), gid: Number(gid), group: primary,
            groups: groups.filter((g) => g.name !== primary && g.members.includes(name)).map((g) => g.name),
            home, shell, system: Number(uid) < 1000,
            locked: locks.has(name) ? locks.get(name) === '1' : null,
        };
    });
    return { users, groups, shells: shells.map((line) => line.trim()).filter((line) => line.startsWith('/')) };
};

export const usersOperation = async (profile, body, command) => {
    const run = async (script, input) => {
        await command(profile, script, 60000, input);
        return { ok: true };
    };
    switch (body.action) {
        case 'users.list':
            return parseUsers((await command(profile, LIST)).output);
        case 'users.add': {
            const name = validName(body.name);
            const groups = validGroups(body.groups);
            const input = body.password ? passwordLine(name, body.password) : undefined;
            const args = [body.createHome === false ? '-M' : '-m'];
            if (body.home) args.push('-d', quote(validPath(body.home, 'Home')));
            if (body.shell) args.push('-s', quote(validPath(body.shell, 'Shell')));
            if (groups.length) args.push('-G', quote(groups.join(',')));
            return run(`set -e; useradd ${args.join(' ')} ${quote(name)}${input ? '; chpasswd' : ''}`, input);
        }
        case 'users.delete':
            return run(`userdel ${body.removeHome === true ? '-r ' : ''}${quote(notRoot(validName(body.name)))}`);
        case 'users.password':
            return run('chpasswd', passwordLine(validName(body.name), body.password));
        case 'users.lock':
            return run(`usermod ${body.locked === true ? '-L' : '-U'} ${quote(validName(body.name))}`);
        case 'users.shell':
            return run(`usermod -s ${quote(validPath(body.shell, 'Shell'))} ${quote(validName(body.name))}`);
        case 'users.groups': {
            const name = quote(validName(body.name));
            const steps = [
                ...validGroups(body.add).map((group) => `gpasswd -a ${name} ${quote(group)}`),
                ...validGroups(body.remove).map((group) => `gpasswd -d ${name} ${quote(group)}`),
            ];
            return steps.length ? run(`set -e; ${steps.join('; ')}`) : { ok: true };
        }
        case 'users.group-add':
            return run(`groupadd ${quote(validName(body.group, 'group'))}`);
        case 'users.group-delete':
            return run(`groupdel ${quote(notRoot(validName(body.group, 'group')))}`);
        default:
            throw invalid('Unknown users operation.');
    }
};
