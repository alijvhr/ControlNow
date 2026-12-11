import { defineConfig } from 'vite';

// Ship the shared operation implementation for the Linux panel daemon.
export default defineConfig({
    publicDir: false,
    build: {
        emptyOutDir: false,
        lib: {
            entry: 'src/host-operations.js',
            formats: ['es'],
            fileName: () => 'panel-operator.mjs',
        },
    },
});
