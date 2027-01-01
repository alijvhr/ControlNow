const cacheName = 'controlnow-shell-v6';
self.addEventListener('install', (event) => {
    event.waitUntil(
        (async () => {
            const cache = await caches.open(cacheName);
            const response = await fetch('/', { cache: 'reload' });
            if (!response.ok)
                throw new Error('The application shell is unavailable.');
            const html = await response.clone().text();
            const assets = [
                ...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g),
            ].map((match) => match[1]);
            await cache.addAll([
                ...new Set(assets),
                '/logo.svg',
                '/icon-192.png',
                '/icon-512.png',
                '/manifest.webmanifest',
            ]);
            await cache.put('/', response);
            await self.skipWaiting();
        })(),
    );
});
self.addEventListener('activate', (event) => {
    event.waitUntil(
        (async () => {
            const keys = await caches.keys();
            await Promise.all(
                keys
                    .filter(
                        (key) =>
                            key.startsWith('controlnow-shell-') &&
                            key !== cacheName,
                    )
                    .map((key) => caches.delete(key)),
            );
            await self.clients.claim();
        })(),
    );
});
self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    if (
        event.request.method !== 'GET' ||
        url.origin !== self.location.origin ||
        url.pathname.startsWith('/api/')
    )
        return;
    event.respondWith(
        fetch(event.request).catch(async () => {
            const cache = await caches.open(cacheName);
            return (await cache.match(event.request)) ?? Response.error();
        }),
    );
});
