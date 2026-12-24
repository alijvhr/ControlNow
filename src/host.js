/* Contract: select the local panel transport in service mode and native SSH in the installed app. */
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { createOperator } from './host-operations.js';
import { panelMode, panelRequest, panelTerminal } from './panel.js';
import { operationLabel, startActivity, trackActivity } from './activity.js';
import { fileTransferActions, requestFileTransfer } from './file-transfers.js';

export const native = isTauri();

export const hostFingerprint = (host, port) =>
    trackActivity('Read SSH host key', () => invoke('ssh_host_fingerprint', { host, port }));

export const terminal = (profile, cols, rows, receive, { vmName = null, containerId = null, tmuxId = null, independent = false } = {}) => {
    let activity;
    const handle = (event) => {
        if (event.kind === 'ready') activity?.complete();
        if (event.kind === 'error') activity?.fail(event.message);
        if (event.kind === 'closed') activity?.fail('The terminal closed before it was ready.');
        receive(event);
    };
    const id = crypto.randomUUID();
    const events = panelMode ? null : new Channel(handle);
    const transport = panelMode ? panelTerminal(cols, rows, handle, { vmName, containerId, tmuxId }) : {
        start: () => invoke('ssh_start', { profile, id, cols, rows, events, vmName, containerId, tmuxId, independent }),
        send: (input) => invoke('ssh_input', { id, input }),
        close: () => invoke('ssh_close', { id }),
    };
    return {
        async start() {
            activity = startActivity(vmName ? 'Open VM console' : containerId ? 'Open container shell' : panelMode ? 'Open panel shell' : 'Connect over SSH');
            try {
                await transport.start();
            } catch (error) {
                activity.fail(error);
                throw error;
            }
        },
        send: transport.send,
        close: () => {
            activity?.cancel();
            return transport.close();
        },
    };
};

const command = async (profile, command, timeout = 30000, input) => ({
    output: await invoke('ssh_exec', {
        profile,
        command,
        seconds: timeout / 1000,
        input,
    }),
});

const nativeOperate = createOperator({
    command,
    files: (profile, request) => invoke('ssh_files', { profile, request }),
});

const requestOperation = (profile, body, { onProgress } = {}) => {
    if (fileTransferActions.has(body.action)) return requestFileTransfer(profile, body, onProgress);
    if (panelMode && ['tmux.list', 'tmux.create'].includes(body.action)) return panelRequest('/tmux', body);
    if (panelMode) return panelRequest(body.action === 'files.preview' ? '/files/preview' : '/operate', body);
    if (body?.action === 'files.preview') return invoke('ssh_file_preview', { profile, path: body.path });
    return nativeOperate(profile, body);
};

export const operate = (profile, body, { label, background = false, onProgress } = {}) => {
    if (background) return requestOperation(profile, body, { onProgress });
    return trackActivity(label ?? operationLabel(body), (report) =>
        requestOperation(profile, body, {
            onProgress: (completed, total) => {
                report(completed, total);
                onProgress?.(completed, total);
            },
        }),
    );
};
