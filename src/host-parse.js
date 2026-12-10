/* Pure parsers for remote command output (no Tauri imports, unit-testable). */

const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
};
const rows = (output) => String(output ?? '').split('\n').map((line) => line.replace(/\r$/, ''));
const sections = (output) => {
    const result = {};
    let key = null;
    for (const line of rows(output)) {
        const marker = line.match(/^@@(\w+)$/);
        if (marker) result[key = marker[1]] = [];
        else if (key) result[key].push(line);
    }
    return result;
};

const UNITS = {
    b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, pb: 1e15,
    k: 1e3, m: 1e6, g: 1e9, t: 1e12,
    kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4, pib: 1024 ** 5,
};
/* '12.1MB' (decimal), '310MiB' (binary), '0B'; anything else is 0. */
export const parseBytes = (value) => {
    const match = String(value ?? '').trim().match(/^([\d.]+)\s*([a-zA-Z]*)$/);
    if (!match) return 0;
    const unit = UNITS[match[2].toLowerCase() || 'b'];
    return unit ? Math.round(Number(match[1]) * unit) : 0;
};
const pair = (value) => String(value ?? '').split('/').map(parseBytes);
const percent = (value) => num(String(value ?? '').replace('%', ''));

export const parseMetrics = (output) => {
    const s = sections(output);
    const text = (key) => (s[key] ?? []).join('\n').trim();
    const cpuFields = text('stat').split(/\s+/).slice(1, 9).map(num);
    const cpuLines = s.cpuinfo ?? [];
    const meminfo = {};
    for (const line of s.meminfo ?? []) {
        const match = line.match(/^(\w+):\s+(\d+)/);
        if (match) meminfo[match[1]] = Number(match[2]) * 1024;
    }
    const memTotal = meminfo.MemTotal ?? 0;
    const available =
        meminfo.MemAvailable ??
        (meminfo.MemFree ?? 0) + (meminfo.Buffers ?? 0) + (meminfo.Cached ?? 0);
    const swapTotal = meminfo.SwapTotal ?? 0;
    const df = text('df').split(/\s+/);
    const diskTotal = df.length >= 6 ? num(df[1]) : 0;
    let rx = 0;
    let tx = 0;
    for (const line of s.net ?? []) {
        const match = line.match(/^\s*([^:\s]+):\s*(.*)$/);
        if (!match || match[1] === 'lo') continue;
        const fields = match[2].split(/\s+/);
        rx += num(fields[0]);
        tx += num(fields[8]);
    }
    const addresses = (s.addr ?? []).flatMap((line) => {
        const match = line.match(/^\d+:\s+([^\s@]+)\S*\s+(inet6?)\s+([^\s/]+)/);
        return match
            ? [{ family: match[2] === 'inet6' ? 'ipv6' : 'ipv4', address: match[3], interface: match[1] }]
            : [];
    });
    return {
        cpu: {
            total: cpuFields.reduce((a, b) => a + b, 0),
            idle: (cpuFields[3] ?? 0) + (cpuFields[4] ?? 0),
        },
        cores: cpuLines.filter((line) => /^processor\b/.test(line)).length || parseInt(text('nproc'), 10) || 0,
        model: (cpuLines.find((line) => /^(model name|Model|Hardware)\s*:/.test(line)) ?? '')
            .replace(/^[^:]*:\s*/, ''),
        memory: { total: memTotal, available, used: Math.max(0, memTotal - available) },
        swap: {
            total: swapTotal,
            used: Math.max(0, swapTotal - (meminfo.SwapFree ?? 0)),
        },
        disk: {
            mount: '/',
            total: diskTotal,
            used: diskTotal ? num(df[2]) : 0,
            free: diskTotal ? num(df[3]) : 0,
        },
        network: { rx, tx },
        sockets: { tcp: parseInt(text('tcp'), 10) || 0, udp: parseInt(text('udp'), 10) || 0 },
        uptime: Math.floor(num(text('uptime').split(/\s+/)[0])),
        load: [0, 1, 2].map((i) => num(text('load').split(/\s+/)[i])),
        os: text('os').replace(/^PRETTY_NAME=/, '').replace(/^["']|["']$/g, ''),
        kernel: text('kernel'),
        addresses,
    };
};

/* GNU ps (5 columns) or busybox ps (4 columns, no %mem); header lines are skipped. */
export const parseProcesses = (output) => ({
    items: rows(output)
        .flatMap((line) => {
            const match = line.match(/^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+(?:([\d.]+)\s+)?(.+)$/);
            return match
                ? [{
                      pid: Number(match[1]),
                      user: match[2],
                      cpu: num(match[3]),
                      memory: num(match[4]),
                      command: match[5].trim(),
                  }]
                : [];
        })
        .sort((a, b) => b.cpu - a.cpu)
        .slice(0, 10),
});

const WATCHED = ['docker', 'nginx', 'ssh', 'sshd', 'ufw', 'fail2ban', 'libvirtd', 'cron', 'crond'];
export const parseServices = (output) => ({
    items: rows(output)
        .flatMap((line) => {
            const [unit = '', load, active, sub] = line.trim().replace(/^[●*×]\s+/, '').split(/\s+/);
            const service = unit.replace(/\.service$/, '');
            if (service === unit || load === 'not-found' || !active) return [];
            return active === 'failed' || WATCHED.includes(service)
                ? [{ name: service, active, sub: sub ?? '' }]
                : [];
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
});

const bare = (ip) => (ip === '::' ? '0.0.0.0' : ip === '::1' ? '127.0.0.1' : ip);
/* '0.0.0.0:8080->80/tcp, :::8080->80/tcp, 9000/tcp'; port ranges keep their first port. */
export const parsePorts = (value) => {
    const seen = new Set();
    return String(value ?? '').split(',').flatMap((part) => {
        const match = part.trim().match(/^(?:(.*):(\d+)(?:-\d+)?->)?(\d+)(?:-\d+)?\/(\w+)$/);
        if (!match) return [];
        const ip = (match[1] ?? '').replace(/^\[|\]$/g, '');
        const port = {
            ip,
            host: match[2] ? Number(match[2]) : null,
            container: Number(match[3]),
            protocol: match[4],
        };
        const key = [bare(ip), port.host, port.container, port.protocol].join('|');
        if (seen.has(key)) return [];
        seen.add(key);
        return [port];
    });
};

export const CONTAINER_FORMAT = [
    '{{.ID}}', '{{.Names}}', '{{.Image}}', '{{.State}}', '{{.Status}}',
    '{{.Label "com.docker.compose.project.working_dir"}}',
    '{{.Label "com.docker.compose.project"}}',
    '{{.Label "com.docker.compose.service"}}',
    '{{.CreatedAt}}', '{{.Command}}', '{{.Ports}}',
].join('\t');
export const parseContainers = (output) =>
    rows(output)
        .filter((line) => /^[0-9a-f]{64}\t/.test(line))
        .map((line) => {
            const [
                id, name, image, state = 'unknown', statusText = '', composeDirectory = '',
                project = '', service = '', created = '', command = '', ports = '',
            ] = line.split('\t');
            return {
                id, name, image, state, statusText, composeDirectory, project, service, created,
                command: command.replace(/^"|"$/g, ''),
                ports: parsePorts(ports),
            };
        });

export const parseStats = (output) => ({
    items: rows(output).flatMap((line) => {
        let row;
        try {
            row = JSON.parse(line);
        } catch {
            return [];
        }
        if (!row?.ID) return [];
        const [memoryUsed, memoryLimit] = pair(row.MemUsage);
        const [networkRx, networkTx] = pair(row.NetIO);
        const [blockRead, blockWrite] = pair(row.BlockIO);
        return [{
            id: row.ID,
            cpu: percent(row.CPUPerc),
            memoryUsed: memoryUsed ?? 0,
            memoryLimit: memoryLimit ?? 0,
            memoryPercent: percent(row.MemPerc),
            networkRx: networkRx ?? 0,
            networkTx: networkTx ?? 0,
            blockRead: blockRead ?? 0,
            blockWrite: blockWrite ?? 0,
            pids: num(row.PIDs),
        }];
    }),
});

export const parseInspect = (output) => {
    const c = JSON.parse(output)?.[0];
    if (!c) throw new Error('Container not found');
    return {
        id: c.Id,
        name: String(c.Name ?? '').replace(/^\//, ''),
        image: c.Config?.Image ?? '',
        command: [c.Path, ...(c.Args ?? [])].filter(Boolean).join(' '),
        created: c.Created ?? '',
        restartPolicy: c.HostConfig?.RestartPolicy?.Name || 'no',
        health: c.State?.Health?.Status ?? 'none',
        environment: (c.Config?.Env ?? []).map((entry) => {
            const at = entry.indexOf('=');
            return at < 0
                ? { key: entry, value: '' }
                : { key: entry.slice(0, at), value: entry.slice(at + 1) };
        }),
        mounts: (c.Mounts ?? []).map((m) => ({
            type: m.Type ?? '',
            source: m.Source ?? '',
            destination: m.Destination ?? '',
            mode: m.Mode ?? '',
            readWrite: m.RW !== false,
        })),
        networks: Object.entries(c.NetworkSettings?.Networks ?? {}).map(([name, n]) => ({
            name,
            ip: n?.IPAddress ?? '',
        })),
        labels: c.Config?.Labels ?? {},
    };
};

export const IMAGE_FORMAT = '{{.ID}}\t{{.Repository}}\t{{.Tag}}\t{{.Size}}\t{{.CreatedAt}}';
/* Output: image rows, then "@@used" followed by one full image id per container. */
export const parseImages = (output) => {
    const [list, used = ''] = String(output ?? '').split(/^@@used$/m);
    const counts = {};
    for (const id of rows(used)) if (id.trim()) counts[id.trim()] = (counts[id.trim()] ?? 0) + 1;
    return {
        items: rows(list).flatMap((line) => {
            const [id, repository = '', tag = '', size = '', created = ''] = line.split('\t');
            return id
                ? [{
                      id,
                      repository,
                      tag,
                      size: parseBytes(size),
                      created,
                      dangling: repository === '<none>' && tag === '<none>',
                      containers: counts[id] ?? 0,
                  }]
                : [];
        }),
    };
};

export const VOLUME_FORMAT = '{{.Name}}\t{{.Driver}}\t{{.Mountpoint}}';
/* Output: volume rows, then "@@used" followed by "<container>\t<comma separated mounts>". */
export const parseVolumes = (output) => {
    const [list, used = ''] = String(output ?? '').split(/^@@used$/m);
    const users = rows(used).flatMap((line) => {
        const [container, mounts = ''] = line.split('\t');
        return container ? [{ container, mounts: mounts.split(',').map((m) => m.trim()) }] : [];
    });
    return {
        items: rows(list).flatMap((line) => {
            const [volume, driver = '', mountpoint = ''] = line.split('\t');
            return volume
                ? [{
                      name: volume,
                      driver,
                      mountpoint,
                      usedBy: users.filter((u) => u.mounts.includes(volume)).map((u) => u.container),
                  }]
                : [];
        }),
    };
};

/* docker network inspect --format with IPAM entries as "subnet|gateway;" */
export const NETWORK_FORMAT =
    '{{.ID}}\t{{.Name}}\t{{.Driver}}\t{{.Scope}}\t{{range .IPAM.Config}}{{.Subnet}}|{{.Gateway}};{{end}}\t{{len .Containers}}';
export const parseNetworks = (output) => ({
    items: rows(output).flatMap((line) => {
        const [id, network, driver = '', scope = '', ipam = '', containers = '0'] = line.split('\t');
        if (!id || !network) return [];
        const [subnet = '', gateway = ''] =
            ipam.split(';').find((entry) => entry.split('|')[0]) ?.split('|') ?? [];
        return [{ id, name: network, driver, scope, subnet, gateway, containers: num(containers) }];
    }),
});

/* ss -tulpnH */
export const parseListening = (output) => ({
    items: rows(output).flatMap((line) => {
        const cols = line.trim().split(/\s+/);
        const protocol = cols[0];
        if (!['tcp', 'udp'].includes(protocol) || cols.length < 5) return [];
        const local = cols[4];
        const at = local.lastIndexOf(':');
        const port = Number(local.slice(at + 1));
        if (at < 0 || !Number.isInteger(port)) return [];
        const proc = line.match(/\("([^"]*)",pid=(\d+)/);
        return [{
            protocol,
            address: local.slice(0, at).replace(/^\[|\]$/g, ''),
            port,
            process: proc?.[1] ?? null,
            pid: proc ? Number(proc[2]) : null,
        }];
    }),
});

/* Compose normalises the project name from the directory name. */
export const composeSummary = (directory, states) => {
    const list = String(states ?? '').split(',').filter((s) => s && s !== 'unknown');
    return {
        project: directory.toLowerCase().replace(/[^a-z0-9_-]/g, ''),
        running: list.filter((s) => s.toLowerCase() === 'running').length,
        total: list.length,
    };
};
