/* Contract: native users can check for signed ControlNow releases and install them from the app. */
import { getVersion } from '@tauri-apps/api/app';
import { Channel, invoke } from '@tauri-apps/api/core';
import { relaunch } from '@tauri-apps/plugin-process';
import { check } from '@tauri-apps/plugin-updater';
import { trackActivity } from './activity.js';

const androidRelease = async (installed) => {
    const response = await fetch('https://api.github.com/repos/alijvhr/ControlNow/releases/latest', {
        signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Release request failed (${response.status})`);
    const release = await response.json();
    const version = /^v(\d+)\.(\d+)\.(\d+)$/.exec(release.tag_name ?? '');
    const current = /^(\d+)\.(\d+)\.(\d+)$/.exec(installed);
    if (!version || !current) throw new Error('Invalid release version');
    const releasedParts = version.slice(1).map(Number);
    const installedParts = current.slice(1).map(Number);
    const changedPart = releasedParts.findIndex((part, index) => part !== installedParts[index]);
    if (changedPart === -1 || releasedParts[changedPart] < installedParts[changedPart]) return null;
    const url = `https://github.com/alijvhr/ControlNow/releases/download/${release.tag_name}/ControlNow-android-arm64.apk`;
    if (!release.assets?.some((asset) => asset.name === 'ControlNow-android-arm64.apk' && asset.browser_download_url === url)) {
        throw new Error('Android APK is missing from the latest release');
    }
    return { version: version[0].slice(1), url };
};

export const initializeUpdates = async (canCloseFile) => {
    const platform = await invoke('native_update_platform').catch(() => null);
    if (!platform) return;
    const android = platform === 'android';
    const version = await getVersion().catch(() => null);
    if (!version) return;

    const dialog = document.querySelector('[data-update-dialog]');
    const opens = document.querySelectorAll('[data-app-updates="open"]');
    const close = dialog.querySelector('[data-app-updates="close"]');
    const run = dialog.querySelector('[data-app-updates="run"]');
    const status = dialog.querySelector('[data-update-status]');
    const dot = document.querySelector('[data-update-dot]');
    const actionLabel = 'Install update';
    let update = null;
    let checking;

    const findUpdate = () => checking ??= (android
        ? androidRelease(version)
        : check({ timeout: 15000 })).finally(() => { checking = null; });

    const showUpdate = (available) => {
        update = available;
        dot.hidden = !update;
        run.textContent = update ? actionLabel : 'Check for updates';
    };

    const describeUpdate = () => update
        ? `ControlNow ${update.version} is available. Installing it will close the app.`
        : 'ControlNow is up to date.';

    // The Android plugin downloads into the app cache, opens the system installer and clears the APK on next launch.
    const installApk = (report) => {
        const onProgress = new Channel();
        onProgress.onmessage = ({ received, total }) => report(received, total);
        return invoke('plugin:apk-updater|install', { url: update.url, onProgress });
    };

    document.querySelectorAll('[data-update-version]').forEach((node) => {
        node.textContent = `Installed version ${version}`;
    });
    opens.forEach((open) => {
        open.hidden = false;
    });
    dialog.addEventListener('cancel', (event) => {
        if (run.disabled) event.preventDefault();
    });

    document.addEventListener('click', async (event) => {
        const action = event.target.closest('button[data-app-updates]')?.dataset.appUpdates;
        if (action === 'open') dialog.showModal();
        if (action === 'close') dialog.close();
        if (action !== 'run' || run.disabled) return;
        run.disabled = close.disabled = true;
        try {
            if (update) {
                if (!(await canCloseFile())) return;
                status.textContent = `Downloading ControlNow ${update.version}…`;
                if (android) {
                    await trackActivity('Install ControlNow update', installApk);
                    status.textContent = 'Confirm the installation in the Android installer.';
                    return;
                }
                await trackActivity('Install ControlNow update', (report) => {
                    let total;
                    let received = 0;
                    return update.downloadAndInstall(({ event, data }) => {
                        if (event === 'Started') total = data.contentLength;
                        if (event === 'Progress') {
                            received += data.chunkLength;
                            report(received, total);
                        }
                        if (event === 'Finished') status.textContent = 'Installing update…';
                    }, { timeout: 120000, restartAfterInstall: true });
                });
                showUpdate(null);
                run.hidden = true;
                if (platform === 'windows') return;
                status.textContent = 'Update installed. Restarting ControlNow…';
                try {
                    await relaunch();
                } catch {
                    status.textContent = 'Update installed. Close and reopen ControlNow to finish.';
                }
                return;
            }
            status.textContent = 'Checking for updates…';
            showUpdate(await trackActivity('Check for ControlNow updates', findUpdate));
            status.textContent = describeUpdate();
        } catch (error) {
            const message = update ? `Could not ${actionLabel.toLowerCase()}` : 'Could not check for updates';
            status.textContent = `${message}: ${error.message || error}`;
        } finally {
            run.disabled = close.disabled = false;
        }
    });

    findUpdate().then((available) => {
        if (available && !run.disabled) {
            showUpdate(available);
            status.textContent = describeUpdate();
        }
    }).catch(() => {}); // The manual check reports any connection error.
};
