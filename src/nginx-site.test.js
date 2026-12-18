import assert from 'node:assert/strict';
import test from 'node:test';
import { nginxSiteConfig, nginxSiteName } from './nginx-site.js';

test('builds proxy and static server blocks', () => {
    const proxy = nginxSiteConfig({ domains: 'a.com www.a.com', kind: 'proxy', target: 'http://127.0.0.1:3000' });
    assert.match(proxy, /server_name a\.com www\.a\.com;/);
    assert.match(proxy, /proxy_pass http:\/\/127\.0\.0\.1:3000;/);
    assert.match(nginxSiteConfig({ domains: 'b.org', kind: 'static', target: '/var/www/b' }), /root \/var\/www\/b;/);
    assert.equal(nginxSiteName('shop.conf'), 'shop');
});

test('rejects values that could inject directives', () => {
    assert.throws(() => nginxSiteConfig({ domains: 'a.com;', kind: 'proxy', target: 'http://x' }), /domains/);
    assert.throws(() => nginxSiteConfig({ domains: 'a.com', kind: 'proxy', target: 'http://x; root /' }), /upstream/);
    assert.throws(() => nginxSiteConfig({ domains: 'a.com', kind: 'static', target: '/var/../etc' }), /folder/);
    assert.throws(() => nginxSiteName('../x'), /site name/);
});
