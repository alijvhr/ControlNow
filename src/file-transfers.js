/* Contract: carry file bytes and rsync progress over the active host transport. */
import { Channel, invoke } from '@tauri-apps/api/core';
import { panelMode, panelRequest, panelUpload } from './panel.js';

export const fileTransferLimit = 100 * 1024 * 1024;
export const fileTransferActions = new Set(['files.localList', 'files.upload', 'files.download', 'files.sync']);

function base64(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve(reader.result.split(',')[1]);
        reader.readAsDataURL(file);
    });
}

async function panelDownload(path, onProgress) {
    const response = await panelRequest('/files/download/start', { path });
    const total = Number(response.headers.get('content-length'));
    const chunks = [];
    let received = 0;
    for await (const chunk of response.body) {
        received += chunk.byteLength;
        chunks.push(chunk);
        onProgress?.(received, total);
    }
    return new Blob(chunks, { type: 'application/octet-stream' });
}

async function panelSync(body, onProgress) {
    const response = await panelRequest('/files/sync/start', body);
    let remaining = '';
    let finished = false;
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        const lines = (remaining + chunk).split('\n');
        remaining = lines.pop();
        for (const line of lines) {
            const event = JSON.parse(line);
            if (event.kind === 'progress') onProgress?.(event.percent, 100);
            if (event.kind === 'error') throw new Error(event.message);
            if (event.kind === 'done') finished = true;
        }
    }
    if (!finished) throw new Error('The rsync connection ended before the copy completed.');
}

export async function requestFileTransfer(profile, body, onProgress) {
    const { action, path, file, ...sync } = body;
    if (action === 'files.upload' && file.size > fileTransferLimit) throw new Error('File exceeds 100 MiB.');
    if (panelMode) {
        if (action === 'files.upload') return panelUpload(path, file, onProgress);
        if (action === 'files.download') return panelDownload(path, onProgress);
        if (action === 'files.sync') return panelSync(sync, onProgress);
    }
    if (action === 'files.localList') return invoke('local_file_list', { path });
    const progress = new Channel(({ completed, total }) => onProgress?.(completed, total));
    if (action === 'files.upload') return invoke('ssh_file_upload', { profile, path, data: await base64(file), progress });
    if (action === 'files.download') return invoke('ssh_file_download', { profile, path, progress });
    return invoke('ssh_rsync', { profile, request: sync, progress });
}
