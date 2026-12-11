/* Contract: select the local panel transport in service mode and native SSH in the installed app. */
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { createOperator } from './host-operations.js';
import { panelMode, panelRequest, panelTerminal } from './panel.js';

export const native = isTauri();

export const hostFingerprint = (host, port) =>
    invoke('ssh_host_fingerprint', { host, port });

export const terminal = (profile, cols, rows, receive, vmName = null) => {
    if (panelMode) return panelTerminal(cols, rows, receive, vmName);
    const id = crypto.randomUUID();
    const events = new Channel(receive);
    return {
        start: () => invoke('ssh_start', { profile, id, cols, rows, events, vmName }),
        send: (input) => invoke('ssh_input', { id, input }),
        close: () => invoke('ssh_close', { id }),
    };
};

const command = async (profile, command, timeout = 30000) => ({
    output: await invoke('ssh_exec', {
        profile,
        command,
        seconds: timeout / 1000,
    }),
});

const nativeOperate = createOperator({
    command,
    files: (profile, request) => invoke('ssh_files', { profile, request }),
});

export const operate = (profile, body) => {
    if (panelMode) return panelRequest(body.action === 'files.preview' ? '/files/preview' : '/operate', body);
    if (body?.action === 'files.preview') return invoke('ssh_file_preview', { profile, path: body.path });
    return nativeOperate(profile, body);
};
