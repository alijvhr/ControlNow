import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    composeSummary,
    parseBytes,
    parseContainers,
    parseFilesystems,
    parseImages,
    parseInspect,
    parseListening,
    parseMetrics,
    parseNetworks,
    parsePorts,
    killCommand,
    parseProcesses,
    parseServices,
    parseStats,
    parseVolumes,
} from './host-parse.js';

const sha = 'a'.repeat(64);

test('parseBytes handles decimal, binary and junk units', () => {
    assert.equal(parseBytes('12.1MB'), 12100000);
    assert.equal(parseBytes('310MiB'), 310 * 1024 ** 2);
    assert.equal(parseBytes('1GiB'), 1024 ** 3);
    assert.equal(parseBytes('0B'), 0);
    assert.equal(parseBytes('1.5kB'), 1500);
    assert.equal(parseBytes('--'), 0);
    assert.equal(parseBytes(''), 0);
});

test('parseMetrics reads every section', () => {
    const out = [
        '@@stat', 'cpu  100 0 50 800 40 5 5 0 0 0',
        '@@cpuinfo', 'processor\t: 0', 'model name\t: AMD EPYC 7B13', 'processor\t: 1',
        '@@nproc', '2',
        '@@meminfo', 'MemTotal:        2000 kB', 'MemFree:  100 kB', 'MemAvailable:   500 kB', 'SwapTotal: 1000 kB', 'SwapFree: 400 kB',
        '@@df', '/dev/sda1 1000 400 600 40% /',
        '@@net',
        'Inter-|   Receive                                                |  Transmit',
        ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
        '    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0',
        '  eth0: 1000 10 0 0 0 0 0 0 2000 20 0 0 0 0 0 0',
        '@@tcp', '12', '@@udp', '3',
        '@@uptime', '3600.55 7000.1', '@@load', '0.10 0.20 0.30 1/100 999',
        '@@os', 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
        '@@kernel', '6.1.0-18-amd64',
        '@@addr',
        '2: eth0    inet 10.0.0.2/24 brd 10.0.0.255 scope global eth0\\       valid_lft forever',
        '2: eth0    inet6 2001:db8::2/64 scope global \\       valid_lft forever',
        '5: veth1@if4    inet 172.18.0.1/16 scope global veth1',
    ].join('\n');
    assert.deepEqual(parseMetrics(out), {
        cpu: { total: 1000, idle: 840 },
        cores: 2,
        model: 'AMD EPYC 7B13',
        memory: { total: 2048000, available: 512000, used: 1536000 },
        swap: { total: 1024000, used: 614400 },
        disk: { mount: '/', total: 1000, used: 400, free: 600 },
        network: { rx: 1000, tx: 2000 },
        sockets: { tcp: 12, udp: 3 },
        uptime: 3600,
        load: [0.1, 0.2, 0.3],
        os: 'Debian GNU/Linux 12 (bookworm)',
        kernel: '6.1.0-18-amd64',
        addresses: [
            { family: 'ipv4', address: '10.0.0.2', interface: 'eth0' },
            { family: 'ipv6', address: '2001:db8::2', interface: 'eth0' },
            { family: 'ipv4', address: '172.18.0.1', interface: 'veth1' },
        ],
    });
});

test('parseMetrics tolerates empty output and falls back to nproc and MemFree', () => {
    const empty = parseMetrics('');
    assert.equal(empty.cores, 0);
    assert.deepEqual(empty.memory, { total: 0, available: 0, used: 0 });
    assert.deepEqual(empty.addresses, []);
    const m = parseMetrics('@@nproc\n4\n@@meminfo\nMemTotal: 10 kB\nMemFree: 2 kB\nBuffers: 1 kB\nCached: 3 kB\n');
    assert.equal(m.cores, 4);
    assert.equal(m.memory.available, 6144);
});

test('parseFilesystems keeps mount names and usage from df while omitting container overlays', () => {
    const output = [
        'Filesystem Type Size Used Avail Use% Mounted on',
        '/dev/sdb1 ext4 100G 88G 7G 93% /mnt/Media Archive',
        'overlay overlay 50G 15G 33G 32% /',
        'overlay overlay 50G 15G 33G 32% /var/lib/docker/overlay2/layer/merged',
        'data pool zfs 20G 1G 19G 5% /data',
        'invalid row',
    ].join('\r\n');
    assert.deepEqual(parseFilesystems(output).items, [
        { source: 'overlay', type: 'overlay', size: '50G', used: '15G', available: '33G', usage: 32, mount: '/' },
        { source: 'data pool', type: 'zfs', size: '20G', used: '1G', available: '19G', usage: 5, mount: '/data' },
        { source: '/dev/sdb1', type: 'ext4', size: '100G', used: '88G', available: '7G', usage: 93, mount: '/mnt/Media Archive' },
    ]);
    assert.deepEqual(parseFilesystems('').items, []);
});

test('parseProcesses joins containers, io and network rates', () => {
    const id = 'b'.repeat(64);
    const nested = 'c'.repeat(64);
    const out = [
        '@@ps',
        '    1 root      0.1 14436 /sbin/init splash',
        ' 4242 www-data  3.2  2048 nginx: worker process',
        '   77 root 8.0 0 [kthread]',
        '   78 root 0.0 128 [reused]',
        '@@ns', '4242 net:[9]',
        '@@cg', `/proc/4242/cgroup:0::/system.slice/docker-${id}.scope/docker-${nested}.scope/tasks`,
        `/proc/77/cgroup:12:cpu:/docker/${nested}/tasks`,
        '@@docker', `${id}\tweb-1`,
        '@@cpus', '24',
        '@@limits', `${id}\t0\t0\t0\t0-17`,
        '@@ticks', '100',
        '@@uptimea', '10', '@@uptimeb', '11.25',
        '@@cpua', '1 100 50 1', '4242 100 40 2', '77 10 10 3', '78 1 1 4',
        '@@cpub', '1 100 50 1', '4242 200 52 2', '77 13 12 3', '78 50 51 5',
        '@@a', '/proc/1/io:read_bytes: 100', '/proc/1/io:write_bytes: 10', '/proc/4242/io:read_bytes: 0', '/proc/4242/io:write_bytes: 0',
        '@@na', 'net:[9] 1000 500',
        '@@b', '/proc/1/io:read_bytes: 4196', '/proc/1/io:write_bytes: 10', '/proc/4242/io:read_bytes: 5', '/proc/4242/io:write_bytes: 6',
        '@@nb', 'net:[9] 3000 800',
    ].join('\n');
    const { items } = parseProcesses(out);
    assert.deepEqual(items.map((p) => p.pid), [4242, 77, 1, 78]);
    assert.deepEqual(items[0], {
        pid: 4242, user: 'www-data', container: 'web-1', cpu: 4.977777777777778, cpuPerCore: 89.6, cpuLimit: 18, memory: 3.2, rss: 2048 * 1024,
        read: 4, write: 4.8, rx: 1600, tx: 240, command: 'nginx: worker process',
    });
    const docker = parseStats(`${JSON.stringify({ ID: id, CPUPerc: '89.6%' })}\n@@cpus\n24\n@@limits\n${id}\t0\t0\t0\t0-17`).items[0];
    assert.equal(items[0].cpu, docker.cpu);
    assert.deepEqual([items[2].container, items[2].cpu, items[2].read, items[2].write, items[2].rx], ['', 0, 3276.8, 0, null]);
    assert.equal(items[1].container, nested.slice(0, 12));
    assert.equal(items[1].cpu, 4);
    assert.equal(items[1].read, null);
    assert.equal(items[3].cpu, null);
    assert.deepEqual(parseProcesses('').items, []);
});

test('parseServices keeps failed and watched units only', () => {
    const out = [
        'docker.service loaded active running Docker Application Container Engine',
        'cron.service loaded active running Regular background program processing daemon',
        'foo.service loaded failed failed Foo thing',
        '● bar.service loaded failed failed Bar thing',
        'random.service loaded active running Random',
        'ssh.service loaded inactive dead OpenBSD Secure Shell server',
        'nginx.service not-found inactive dead nginx.service',
        'sys-devices.device loaded active plugged x',
    ].join('\n');
    assert.deepEqual(parseServices(out).items, [
        { name: 'bar', active: 'failed', sub: 'failed' },
        { name: 'cron', active: 'active', sub: 'running' },
        { name: 'docker', active: 'active', sub: 'running' },
        { name: 'foo', active: 'failed', sub: 'failed' },
        { name: 'ssh', active: 'inactive', sub: 'dead' },
    ]);
    assert.deepEqual(parseServices('').items, []);
});

test('parsePorts parses mappings, dedupes IPv6 twins and keeps exposed-only ports', () => {
    assert.deepEqual(parsePorts('0.0.0.0:8080->80/tcp, :::8080->80/tcp, 9000/tcp'), [
        { ip: '0.0.0.0', host: 8080, container: 80, protocol: 'tcp' },
        { ip: '', host: null, container: 9000, protocol: 'tcp' },
    ]);
    assert.deepEqual(parsePorts('[::]:53->53/udp, 127.0.0.1:5353->53/udp'), [
        { ip: '::', host: 53, container: 53, protocol: 'udp' },
        { ip: '127.0.0.1', host: 5353, container: 53, protocol: 'udp' },
    ]);
    assert.equal(parsePorts('0.0.0.0:8000-8010->8000-8010/tcp')[0].host, 8000);
    assert.deepEqual(parsePorts(''), []);
});

test('parseContainers reads the tab separated format', () => {
    const line = [sha, 'web', 'nginx:1', 'running', 'Up 2 hours', '/opt/services/web', 'web', 'app',
        '2024-01-01 10:00:00 +0000 UTC', '"nginx -g \'daemon off;\'"', '0.0.0.0:80->80/tcp'].join('\t');
    const [c] = parseContainers(`${line}\nnoise\n`);
    assert.equal(c.project, 'web');
    assert.equal(c.service, 'app');
    assert.equal(c.command, "nginx -g 'daemon off;'");
    assert.equal(c.ports[0].host, 80);
    const [bare] = parseContainers([sha, 'x', 'img', 'exited', 'Exited (0)'].join('\t'));
    assert.equal(bare.project, '');
    assert.deepEqual(bare.ports, []);
    assert.deepEqual(parseContainers(''), []);
});

test('parseStats parses docker stats json lines', () => {
    const row = { ID: sha, CPUPerc: '1.50%', MemUsage: '310MiB / 1GiB', MemPerc: '30.27%', NetIO: '12.1MB / 7.62kB', BlockIO: '0B / 4.1kB', PIDs: '7' };
    const { items } = parseStats(`${JSON.stringify(row)}\nnot json\n{}\n@@cpus\n24\n@@limits\n${sha}\t1000000000\t0\t0\t`);
    assert.deepEqual(items, [{
        id: sha, cpu: 1.5, cpuLimit: 1, memoryUsed: 310 * 1024 ** 2, memoryLimit: 1024 ** 3, memoryPercent: 30.27,
        networkRx: 12100000, networkTx: 7620, blockRead: 0, blockWrite: 4100, pids: 7,
    }]);
    assert.deepEqual(parseStats('').items, []);
    assert.equal(parseStats(JSON.stringify({ ID: 'x', MemUsage: '--', PIDs: '--' })).items[0].memoryUsed, 0);
});

test('parseStats normalizes Docker CPU usage against the tightest CPU limit', () => {
    const stats = [
        { ID: 'quota', CPUPerc: '150%' },
        { ID: 'unlimited', CPUPerc: '400%' },
        { ID: 'cpuset', CPUPerc: '240%' },
        { ID: 'fractional', CPUPerc: '17.5%' },
        { ID: 'unknown', CPUPerc: '25%' },
    ].map((row) => JSON.stringify(row));
    const { items } = parseStats([
        ...stats, '@@cpus', '24', '@@limits',
        'quota\t0\t200000\t100000\t0-3',
        'unlimited\t0\t0\t0\t',
        'cpuset\t8000000000\t0\t0\t1,4-6,6',
        'fractional\t250000000\t0\t0\t',
    ].join('\n'));
    assert.deepEqual(items.map((item) => [item.cpu, item.cpuLimit]), [
        [75, 2], [400 / 24, 24], [60, 4], [70, 0.25], [null, null],
    ]);
});

test('parseInspect maps the container JSON', () => {
    const json = JSON.stringify([{
        Id: sha, Name: '/web', Created: '2024-01-01T00:00:00Z', Path: 'nginx', Args: ['-g', 'daemon off;'],
        State: { Health: { Status: 'healthy' } },
        HostConfig: { RestartPolicy: { Name: '' } },
        Config: { Image: 'nginx:1', Env: ['A=b=c', 'EMPTY'], Labels: { x: 'y' } },
        Mounts: [{ Type: 'bind', Source: '/h', Destination: '/c', Mode: 'ro', RW: false }, { Type: 'volume', Source: '/v', Destination: '/d', Mode: 'z', RW: true }],
        NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2' } } },
    }]);
    const r = parseInspect(json);
    assert.equal(r.name, 'web');
    assert.equal(r.command, 'nginx -g daemon off;');
    assert.equal(r.restartPolicy, 'no');
    assert.equal(r.health, 'healthy');
    assert.deepEqual(r.environment, [{ key: 'A', value: 'b=c' }, { key: 'EMPTY', value: '' }]);
    assert.equal(r.mounts[0].readWrite, false);
    assert.deepEqual(r.networks, [{ name: 'bridge', ip: '172.17.0.2' }]);
    const bare = parseInspect('[{"Id":"x"}]');
    assert.equal(bare.health, 'none');
    assert.deepEqual(bare.mounts, []);
    assert.throws(() => parseInspect('[]'));
});

test('parseImages counts containers and flags dangling images', () => {
    const out = [
        ['sha256:aaa', 'nginx', '1', '187MB', '2024-01-01 00:00:00 +0000 UTC'].join('\t'),
        ['sha256:bbb', '<none>', '<none>', '1.2GB', '2024-01-02'].join('\t'),
        '@@used', 'sha256:aaa', 'sha256:aaa', '',
    ].join('\n');
    const { items } = parseImages(out);
    assert.equal(items[0].size, 187e6);
    assert.equal(items[0].containers, 2);
    assert.equal(items[0].dangling, false);
    assert.equal(items[1].dangling, true);
    assert.equal(items[1].containers, 0);
    assert.deepEqual(parseImages('').items, []);
});

test('parseVolumes finds users by volume name', () => {
    const out = ['data\tlocal\t/var/lib/docker/volumes/data/_data', 'orphan\tlocal\t/x', '@@used', 'db\tdata,/etc/conf', 'web\t', ''].join('\n');
    const { items } = parseVolumes(out);
    assert.deepEqual(items[0].usedBy, ['db']);
    assert.deepEqual(items[1].usedBy, []);
    assert.deepEqual(parseVolumes('').items, []);
});

test('parseNetworks reads IPAM and handles networks without it', () => {
    const out = ['abc\tbridge\tbridge\tlocal\t172.17.0.0/16|172.17.0.1;\t2', 'def\thost\thost\tlocal\t\t0', 'ghi\tdual\tbridge\tlocal\t|;fd00::/64|fd00::1;\t1'].join('\n');
    const { items } = parseNetworks(out);
    assert.deepEqual(items[0], { id: 'abc', name: 'bridge', driver: 'bridge', scope: 'local', subnet: '172.17.0.0/16', gateway: '172.17.0.1', containers: 2 });
    assert.equal(items[1].subnet, '');
    assert.equal(items[2].subnet, 'fd00::/64');
    assert.deepEqual(parseNetworks('').items, []);
});

test('parseListening handles IPv6, wildcard and missing process info', () => {
    const out = [
        'Netid State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
        'tcp   LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=801,fd=3))',
        'tcp   LISTEN 0 4096 [::]:22 [::]:*',
        'udp   UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:* users:(("systemd-resolve",pid=500,fd=13))',
        'tcp   LISTEN 0 511 *:80 *:*',
    ].join('\n');
    const { items } = parseListening(out);
    assert.equal(items.length, 4);
    assert.deepEqual(items[0], { protocol: 'tcp', address: '0.0.0.0', port: 22, process: 'sshd', pids: [801] });
    assert.deepEqual(items[1], { protocol: 'tcp', address: '::', port: 22, process: null, pids: [] });
    assert.equal(items[2].address, '127.0.0.53%lo');
    assert.equal(items[3].address, '*');
    assert.deepEqual(parseListening('').items, []);
});

test('parseListening groups workers and preserves different owners, transports, and addresses', () => {
    const { items } = parseListening([
        'udp UNCONN 0 0 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=4,fd=1),("nginx",pid=2,fd=1),("other",pid=7,fd=1))',
        'udp UNCONN 0 0 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=3,fd=2),("nginx",pid=4,fd=3))',
        'tcp LISTEN 0 0 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=4,fd=4))',
        'udp UNCONN 0 0 [::]:443 [::]:* users:(("nginx",pid=4,fd=5))',
    ].join('\n'));
    assert.deepEqual(items.map(({ protocol, address, process, pids }) => [protocol, address, process, pids]), [
        ['udp', '0.0.0.0', 'nginx', [2, 3, 4]], ['udp', '0.0.0.0', 'other', [7]],
        ['tcp', '0.0.0.0', 'nginx', [4]], ['udp', '::', 'nginx', [4]],
    ]);
});

test('composeSummary normalises the project name and counts states', () => {
    assert.deepEqual(composeSummary('My App.v2', 'web=running,db=running,job=exited,'), {
        project: 'myappv2', running: 2, total: 3,
        containers: [{ service: 'web', state: 'running' }, { service: 'db', state: 'running' }, { service: 'job', state: 'exited' }],
    });
    assert.deepEqual(composeSummary('web', 'unknown'), { project: 'web', running: 0, total: 0, containers: [] });
    assert.deepEqual(composeSummary('web', ''), { project: 'web', running: 0, total: 0, containers: [] });
});

test('killCommand validates pid and signal', () => {
    assert.equal(killCommand(42), 'kill -TERM 42');
    assert.equal(killCommand(42, 'KILL'), 'kill -KILL 42');
    for (const pid of [0, -1, 1.5, NaN, '5', '1; rm -rf /', null]) assert.throws(() => killCommand(pid), /Invalid pid/);
    assert.throws(() => killCommand(1, 'HUP; ls'), /Invalid signal/);
});
