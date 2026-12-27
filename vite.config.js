import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import packageMetadata from './package.json' with { type: 'json' };

// Each release gets its own offline cache, so the service worker reinstalls and drops the old one.
const versionServiceWorker = {
    name: 'controlnow-sw-version',
    apply: 'build',
    async writeBundle({ dir }) {
        const file = `${dir}/sw.js`;
        const source = await readFile(file, 'utf8');
        const versioned = source.replace("'controlnow-shell-v6'", `'controlnow-shell-${packageMetadata.version}'`);
        if (versioned === source) throw new Error('sw.js has no cache name to version');
        await writeFile(file, versioned);
    },
};

export default defineConfig({
    plugins: [versionServiceWorker],
    build: {
        rollupOptions: {
            input: {
                main: fileURLToPath(new URL('./index.html', import.meta.url)),
                editor: fileURLToPath(new URL('./editor.html', import.meta.url)),
            },
        },
    },
});
