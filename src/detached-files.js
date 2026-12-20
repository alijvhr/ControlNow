/* Contract: desktop editor windows hold documents while the main window owns SSH access. */
import { emitTo, TauriEvent } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';

const requestEvent = 'controlnow-editor-request';
const responseEvent = 'controlnow-editor-response';
const send = (label, event, payload) => emitTo({ kind: 'Window', label }, event, payload);

export const connectDetachedEditor = async (receive) => {
    const current = getCurrentWindow();
    await current.listen(responseEvent, ({ payload }) => receive(payload));
    return (type, data) => send('main', requestEvent, { label: current.label, type, ...data });
};

export const manageDetachedFiles = ({ save, beforeClose, notify }) => {
    const main = getCurrentWindow();
    const windows = new Map();
    const guard = async () => {
        if (windows.size) {
            notify('Close the detached editors first.');
            return false;
        }
        return beforeClose();
    };
    const handleRequest = async ({ payload }) => {
        const session = windows.get(payload?.label);
        if (!session) return;
        const reply = (data) => send(payload.label, responseEvent, data);
        if (payload.type === 'ready' && session.snapshot) {
            await reply({ type: 'document', snapshot: session.snapshot });
        } else if (payload.type === 'opened') {
            session.snapshot = null;
            session.opened();
        } else if (payload.type === 'save' && !session.snapshot && typeof payload.content === 'string') {
            if (session.saving) {
                await reply({ type: 'saved', id: payload.id, message: 'A save is still in progress.' });
                return;
            }
            session.saving = true;
            let message;
            try {
                const result = await save(session, payload.content);
                session.hash = result.hash;
            } catch (error) {
                message = error?.message ?? String(error);
            } finally {
                session.saving = false;
            }
            await reply({ type: 'saved', id: payload.id, message });
        }
    };
    const listener = main.listen(requestEvent, (event) => {
        handleRequest(event).catch((error) => notify(error?.message ?? String(error)));
    });
    listener.catch((error) => notify(error?.message ?? String(error)));
    main.onCloseRequested(async (event) => {
        if (!(await guard())) event.preventDefault();
    }).catch((error) => notify(error?.message ?? String(error)));

    const find = (host, path) => [...windows.values()].find((session) => session.host === host && session.path === path);
    return {
        guard,
        async focus(host, path) {
            const session = find(host, path);
            if (!session) return false;
            await session.window.unminimize();
            await session.window.setFocus();
            return true;
        },
        async open({ host, path, hash, snapshot }) {
            await listener;
            if (find(host, path)) throw new Error('This file already has a detached editor.');
            const label = `file-editor-${crypto.randomUUID()}`;
            const child = new WebviewWindow(label, {
                url: 'editor.html',
                title: `${path} — ControlNow`,
                width: 960,
                height: 700,
                minWidth: 360,
                minHeight: 300,
                onNewWindow: 'deny',
            });
            let timeout;
            try {
                await new Promise((opened, failed) => {
                    timeout = setTimeout(() => failed(new Error('The editor window did not load.')), 12_000);
                    windows.set(label, { host, path, hash, snapshot, window: child, opened });
                    child.once('tauri://error', ({ payload }) => failed(new Error(String(payload))));
                    child.once(TauriEvent.WINDOW_DESTROYED, () => {
                        windows.delete(label);
                        failed(new Error('The editor window closed.'));
                    }).catch(failed);
                });
            } catch (error) {
                windows.delete(label);
                await child.destroy().catch(() => {});
                throw error;
            } finally {
                clearTimeout(timeout);
            }
        },
    };
};
