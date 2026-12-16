/* Contract: use the system clipboard in the installed app and the browser clipboard in the panel. */
import { isTauri } from '@tauri-apps/api/core';
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager';

export const readClipboardText = async () =>
    isTauri() ? readText() : navigator.clipboard.readText();

export const writeClipboardText = async (text) =>
    isTauri() ? writeText(text) : navigator.clipboard.writeText(text);
