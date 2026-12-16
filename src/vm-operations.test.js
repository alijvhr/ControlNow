import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
