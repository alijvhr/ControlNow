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

/* df -hPT prints one line per filesystem, including mount paths with spaces. */
export const parseFilesystems = (output) => ({
    items: rows(output).flatMap((line) => {
        const match = line.match(/^\s*(.+?)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)%\s+(\/.*)$/);
        if (!match) return [];
        const [, source, type, size, used, available, usage, mount] = match;
        if (type === 'overlay' && mount !== '/') return [];
        return [{ source, type, size, used, available, usage: Number(usage), mount }];
    }).sort((a, b) => a.mount.localeCompare(b.mount)),
});

/* Sections come from PROCESSES_SCRIPT: ps rows, cgroups, Docker metadata and two /proc samples. */
const procIo = (lines) => {
    const io = {};
    for (const line of lines) {
        const m = line.match(/^\/proc\/(\d+)\/io:(read|write)_bytes:\s*(\d+)/);
        if (m) (io[m[1]] ??= {})[m[2]] = Number(m[3]);
    }
    return io;
};
const procNet = (lines) => Object.fromEntries(lines.flatMap((line) => {
    const [ns, rx, tx] = line.trim().split(/\s+/);
    return ns && tx !== undefined ? [[ns, { rx: num(rx), tx: num(tx) }]] : [];
}));
const procCpu = (lines) => new Map(lines.flatMap((line) => {
    const match = /^(\d+) (\d+) (\d+) (\d+)$/.exec(line);
    if (!match) return [];
    const [, pid, userTicks, systemTicks, start] = match;
    return [[pid, { ticks: Number(userTicks) + Number(systemTicks), start }]];
}));

export const parseProcesses = (output) => {
    const s = sections(output);
    const limits = parseCpuLimits(s.cpus, s.limits);
    const names = new Map((s.docker ?? []).flatMap((line) => {
        const [id, name] = line.split('\t');
        return id && name ? [[id.trim(), name.trim()]] : [];
    }));
    const containers = new Map();
    for (const line of s.cg ?? []) {
        const pid = /^\/proc\/(\d+)\/cgroup:/.exec(line)?.[1];
        if (!pid) continue;
        const ids = [...line.matchAll(/\/docker[-/]([0-9a-f]{12,64})(?=(?:\.scope)?(?:\/|$))/g)].reverse();
        // A nested cgroup may mention another Docker daemon's container. Prefer IDs known on this host.
        const matching = ids.find(([, id]) => names.has(id) || limits.has(id)) ?? (!containers.has(pid) ? ids[0] : null);
        if (matching) containers.set(pid, matching[1]);
    }
    const netns = Object.fromEntries((s.ns ?? []).flatMap((line) => {
        const [pid, ns] = line.trim().split(/\s+/);
        return ns ? [[pid, ns]] : [];
    }));
    const [io1, io2, n1, n2] = [procIo(s.a ?? []), procIo(s.b ?? []), procNet(s.na ?? []), procNet(s.nb ?? [])];
    const [cpu1, cpu2] = [procCpu(s.cpua ?? []), procCpu(s.cpub ?? [])];
    const elapsed = Number(s.uptimeb?.[0]) - Number(s.uptimea?.[0]);
    const ticks = num(s.ticks?.[0]);
    const rate = (x, y) => (elapsed > 0 && Number.isFinite(x) && Number.isFinite(y) ? Math.max(0, y - x) / elapsed : null);
    return {
        items: (s.ps ?? [])
            .flatMap((line) => {
                const m = line.match(/^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(.+)$/);
                if (!m) return [];
                const [, pid, user, memory, rss, command] = m;
                const ns = netns[pid];
                const container = containers.get(pid);
                const cpuLimit = limits.get(container) ?? null;
                const before = cpu1.get(pid);
                const after = cpu2.get(pid);
                const cpuPerCore = elapsed > 0 && ticks > 0 && before && after?.start === before.start && after.ticks >= before.ticks
                    ? (100 * (after.ticks - before.ticks)) / (ticks * elapsed)
                    : null;
                return [{
                    pid: Number(pid),
                    user,
                    container: names.get(container) ?? container?.slice(0, 12) ?? '',
                    cpu: cpuPerCore === null ? null : cpuPerCore / (cpuLimit ?? 1),
                    cpuPerCore,
                    cpuLimit,
                    memory: num(memory),
                    rss: Number(rss) * 1024,
                    read: rate(io1[pid]?.read, io2[pid]?.read),
                    write: rate(io1[pid]?.write, io2[pid]?.write),
                    rx: ns ? rate(n1[ns]?.rx, n2[ns]?.rx) : null,
                    tx: ns ? rate(n1[ns]?.tx, n2[ns]?.tx) : null,
                    command: command.trim(),
                }];
            })
            .sort((x, y) => (y.cpu ?? -1) - (x.cpu ?? -1)),
    };
};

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

const cpusetSize = (value) => {
    if (!/^[0-9]+(?:-[0-9]+)?(?:,[0-9]+(?:-[0-9]+)?)*$/.test(value)) return 0;
    const ranges = value.split(',').map((part) => {
        const [start, end = start] = part.split('-').map(Number);
        return [start, end];
    }).sort(([a], [b]) => a - b);
    let size = 0;
    let last = -1;
    for (const [start, end] of ranges) {
        if (end < start) return 0;
        size += Math.max(0, end - Math.max(start, last + 1) + 1);
        last = Math.max(last, end);
    }
    return size;
};

const parseCpuLimits = (host = [], limits = []) => {
    const hostCpus = num(host[0]);
    return new Map(limits.filter(Boolean).map((line) => {
        const [id, nano, quota, period, cpuset = ''] = line.split('\t');
        const caps = [hostCpus, num(nano) / 1e9, num(quota) / (num(period) || 100000), cpusetSize(cpuset)];
        const activeCaps = caps.filter((n) => n > 0);
        return [id, activeCaps.length ? Math.min(...activeCaps) : null];
    }));
};

export const parseStats = (output) => {
    const [stats, metadata = ''] = String(output ?? '').split(/(?=^@@cpus\r?$)/m);
    const { cpus, limits } = sections(metadata);
    const cpuLimits = parseCpuLimits(cpus, limits);
    return { items: rows(stats).flatMap((line) => {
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
        const cpuLimit = cpuLimits.get(row.ID) ?? null;
        return [{
            id: row.ID,
            cpu: cpuLimit ? percent(row.CPUPerc) / cpuLimit : null,
            cpuLimit,
            memoryUsed: memoryUsed ?? 0,
            memoryLimit: memoryLimit ?? 0,
            memoryPercent: percent(row.MemPerc),
            networkRx: networkRx ?? 0,
            networkTx: networkTx ?? 0,
            blockRead: blockRead ?? 0,
            blockWrite: blockWrite ?? 0,
            pids: num(row.PIDs),
        }];
    }) };
};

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

/* ss -tulpnH can repeat a socket across workers and list multiple owners on one line. */
export const parseListening = (output) => {
    const sockets = new Map();
    for (const line of rows(output)) {
        const cols = line.trim().split(/\s+/);
        const protocol = cols[0];
        if (!['tcp', 'udp'].includes(protocol) || cols.length < 5) continue;
        const local = cols[4];
        const at = local.lastIndexOf(':');
        const port = Number(local.slice(at + 1));
        if (at < 0 || !Number.isInteger(port)) continue;
        const address = local.slice(0, at).replace(/^\[|\]$/g, '');
        const owners = Array.from(line.matchAll(/\("((?:[^"\\]|\\.)*)",pid=(\d+)/g));
        for (const [, process = null, pid] of owners.length ? owners : [[]]) {
            const key = JSON.stringify([address, port, protocol, process]);
            if (!sockets.has(key)) sockets.set(key, { protocol, address, port, process, pids: new Set() });
            if (pid) sockets.get(key).pids.add(Number(pid));
        }
    }
    return { items: [...sockets.values()].map((socket) => ({
        ...socket,
        pids: [...socket.pids].sort((a, b) => a - b),
    })) };
};

/* Compose normalises the project name from the directory name. */
export const composeSummary = (directory, states) => {
    // "<service>=<state>" entries; a bare "unknown" means Compose could not answer.
    const containers = String(states ?? '').split(',').filter((s) => s.includes('=')).map((s) => {
        const [service, state] = s.split('=');
        return { service, state };
    });
    return {
        project: directory.toLowerCase().replace(/[^a-z0-9_-]/g, ''),
        running: containers.filter(({ state }) => state.toLowerCase() === 'running').length,
        total: containers.length,
        containers,
    };
};

/* Builds `kill -TERM|-KILL <pid>`; pid must be a positive integer, signal TERM (default) or KILL. */
export const killCommand = (pid, signal = 'TERM') => {
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid pid');
    if (signal !== 'TERM' && signal !== 'KILL') throw new Error('Invalid signal');
    return `kill -${signal} ${pid}`;
};
