/* Contract: hand web links in the installed app to the system browser. */
import { isTauri } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { toast } from './ui.js';

const openExternalLink = (event) => {
    if (event.defaultPrevented || event.button !== (event.type === 'auxclick' ? 1 : 0)) return;
    const link = event.target instanceof Element && event.target.closest('a[href]:not([download])');
    if (!link) return;

    if (!['http:', 'https:'].includes(link.protocol) || link.origin === location.origin) return;

    event.preventDefault();
    openUrl(link.href).catch(() => toast('Could not open the link in your browser.'));
};

if (isTauri()) {
    document.addEventListener('click', openExternalLink);
    document.addEventListener('auxclick', openExternalLink);
}
