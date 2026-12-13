/* Contract: show the version of this web build or installed Tauri app in Settings. */
import { getVersion } from '@tauri-apps/api/app';
import { isTauri } from '@tauri-apps/api/core';
import packageMetadata from '../package.json';

const showVersion = async () => {
    const version = isTauri()
        ? await getVersion().catch(() => packageMetadata.version)
        : packageMetadata.version;

    document.querySelectorAll('[data-app-version]').forEach((element) => {
        element.textContent = version;
    });
};

showVersion();
