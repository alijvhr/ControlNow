import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOperator } from './host-operations.js';

test('VM details retain hardware and IP data when an address source fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'controlnow-vm-'));
    try {
        writeFileSync(join(dir, 'virsh'), `#!/bin/sh
case "$1" in
  dominfo) echo 'CPU(s): 2' ;;
  domblklist) echo 'disk vda /vm/disk.qcow2' ;;
  domblkinfo) echo 'vda 10 GiB' ;;
  domiflist) echo 'vnet0 network default 52:54:00:00:00:01' ;;
  domifaddr) case "$5" in agent) exit 1 ;; lease) echo '192.0.2.1/24' ;; arp) echo '192.0.2.2/24' ;; esac ;;
  domstats) echo 'cpu.time=1' ;;
esac
`, { mode: 0o755 });
        const operate = createOperator({ command: async (_profile, script) => ({
            output: execFileSync('sh', ['-c', script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' }),
        }) });
        const { output } = await operate(null, { action: 'vm.details', name: 'example' });
        for (const value of ['CPU(s): 2', 'disk vda', 'vda 10 GiB', 'vnet0 network', '192.0.2.1/24', 'Address source unavailable.', '192.0.2.2/24', 'cpu.time=1'])
            assert.ok(output.includes(value), value);
        await assert.rejects(operate(null, { action: 'vm.details', name: 'bad;name' }), /Invalid name/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// Fake virsh and qemu-img that log their arguments; behaviour is steered by environment variables.
const XML = `<domain type='kvm'>
  <name>t1</name>
  <uuid>cbe8b2c1-058e-44b9-93da-60c94ada47de</uuid>
  <memory unit='KiB'>524288</memory>
  <devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='/vm/a.qcow2'/>
      <target dev='vda' bus='virtio'/>
    </disk>
  </devices>
</domain>`;
const withHost = async (env, run) => {
    const dir = mkdtempSync(join(tmpdir(), 'controlnow-vmhw-'));
    const log = join(dir, 'log');
    try {
        writeFileSync(join(dir, 'virsh'), `#!/bin/sh
echo "virsh $*" >> "$LOG"
case "$*" in *"$FAIL_ON"*) echo 'boom' >&2; exit 1 ;; esac
case "$1" in
  domstate) echo "\${STATE:-shut off}" ;;
  domuuid) echo cbe8b2c1-058e-44b9-93da-60c94ada47de ;;
  dumpxml) cat "$XMLFILE" ;;
  vcpucount) echo 4 ;;
  domblklist) echo ' file   disk   vda   /vm/a.qcow2' ;;
  domblkinfo) echo 'Capacity:       10737418240' ;;
esac
`, { mode: 0o755 });
        writeFileSync(join(dir, 'qemu-img'), `#!/bin/sh
echo "qemu-img $*" >> "$LOG"
[ "$1" != info ] || printf '{\\n    "virtual-size": 10737418240,\\n}\\n'
`, { mode: 0o755 });
        writeFileSync(join(dir, 'xml'), XML);
        writeFileSync(log, '');
        const operate = createOperator({ command: async (_profile, script, _timeout, input) => ({
            output: execFileSync('sh', ['-c', script], { input: input ?? '', stdio: 'pipe', encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log, XMLFILE: join(dir, 'xml'), FAIL_ON: 'nothing-fails', ...env } }),
        }) });
        await run((action, extra) => operate(null, { action: `vm.${action}`, name: 't1', ...extra }), () => readFileSync(log, 'utf8'));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
};

test('VM hardware input is rejected before anything runs on the host', () => withHost({}, async (run, log) => {
    const bad = "x'; touch /tmp/pwned; '";
    const nic = { type: 'network', source: 'default', model: 'virtio' };
    const disk = { path: '/vm/n.qcow2', size: 1, format: 'qcow2', bus: 'virtio' };
    const cases = [
        ['config', { name: bad }],
        ['cpu', { count: bad, maximum: 2 }], ['cpu', { count: 3, maximum: 2 }],
        ['memory', { memory: 256, maximum: bad }],
        ['autostart', { enabled: bad }],
        ['disk.resize', { target: bad, size: 1 }], ['disk.resize', { target: 'vda', size: bad }],
        ['disk.add', { ...disk, path: 'relative' }], ['disk.add', { ...disk, path: '/a\nb' }],
        ['disk.add', { ...disk, format: bad }], ['disk.add', { ...disk, bus: bad }], ['disk.add', { ...disk, source: bad }],
        ['disk.remove', { target: bad }],
        ['media', { target: 'sda', source: bad }],
        ['net.add', { ...nic, type: bad }], ['net.add', { ...nic, source: bad }], ['net.add', { ...nic, model: bad }], ['net.add', { ...nic, mac: bad }],
        ['net.update', { ...nic, mac: bad, link: 'up' }], ['net.update', { ...nic, mac: '52:54:00:00:00:01', link: bad }],
        ['net.remove', { mac: bad }],
        ['define', { xml: XML, hash: bad }],
        ['define', { xml: XML.replace('<name>t1</name>', '<name>t2</name>'), hash: 'a'.repeat(64) }],
        ['define', { xml: XML.replace('<name>t1</name>', '<!-- <name>t1</name> --><name>t2</name>'), hash: 'a'.repeat(64) }],
        ['define', { xml: XML.replace('<devices>', '<name>t2</name><devices>'), hash: 'a'.repeat(64) }],
    ];
    for (const [action, extra] of cases)
        await assert.rejects(run(action, extra), { statusCode: 400 }, `${action} ${JSON.stringify(extra)}`);
    assert.equal(log(), '');
}));

test('CPU and memory change the current value first when lowering and the maximum first when raising', async () => {
    for (const [count, maximum, order] of [[1, 2, /--count 1 --config[\s\S]*--count 2 --maximum/], [6, 8, /--count 8 --maximum[\s\S]*--count 6 --config/]])
        await withHost({}, async (run, log) => {
            await run('cpu', { count, maximum });
            assert.match(log(), order);
            assert.doesNotMatch(log(), /--live/);
        });
    for (const [memory, maximum, order] of [[128, 256, /setmem [^\n]*131072 --config[\s\S]*setmaxmem/], [512, 1024, /setmaxmem [\s\S]*setmem [^\n]*524288 --config/]])
        await withHost({}, async (run, log) => {
            await run('memory', { memory, maximum });
            assert.match(log(), order);
        });
});

test('a running VM gets live changes, and a live failure is never reported as success', async () => {
    await withHost({ STATE: 'running' }, async (run, log) => {
        assert.equal((await run('cpu', { count: 2, maximum: 4 })).message, 'CPU settings applied.');
        assert.match(log(), /--count 2 --live/);
        assert.match((await run('cpu', { count: 6, maximum: 8 })).message, /fully shut down/);
    });
    await withHost({ STATE: 'running', FAIL_ON: '--count 2 --live' }, async (run) =>
        assert.rejects(run('cpu', { count: 2, maximum: 4 }), /Saved to the persistent configuration, but applying it to the running VM failed: boom/));
});

test('shrinking needs the flag and a shut off VM; a running VM uses blockresize', async () => {
    await withHost({}, async (run, log) => {
        await assert.rejects(run('disk.resize', { target: 'vda', size: 5 }), /must be confirmed/);
        assert.doesNotMatch(log(), /qemu-img resize/);
        await run('disk.resize', { target: 'vda', size: 5, shrink: true });
        assert.match(log(), /qemu-img resize -f qcow2 --shrink \/vm\/a\.qcow2 5368709120/);
        await run('disk.resize', { target: 'vda', size: 20, shrink: true });
        assert.match(log(), /qemu-img resize -f qcow2 \/vm\/a\.qcow2 21474836480/);
    });
    await withHost({ STATE: 'running' }, async (run, log) => {
        await assert.rejects(run('disk.resize', { target: 'vda', size: 5, shrink: true }), /Shut the VM down/);
        await run('disk.resize', { target: 'vda', size: 20 });
        assert.match(log(), /virsh blockresize [^\n]*21474836480B/);
        assert.doesNotMatch(log(), /qemu-img/);
    });
});

test('XML is defined only against the configuration it was loaded from', () => withHost({}, async (run, log) => {
    const { hash } = await run('config');
    await assert.rejects(run('define', { xml: XML, hash: '0'.repeat(64) }), /changed on the host/);
    assert.doesNotMatch(log(), /virsh define/);
    await run('define', { xml: XML, hash });
    assert.match(log(), /virsh define --file \S+ --validate/);
}));
