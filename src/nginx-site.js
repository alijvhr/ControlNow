/* Contract: validate a new-site request and build a plain HTTP Nginx server block for it. */
const fail = (message) => Object.assign(new Error(message), { statusCode: 400 });
const domain = /^(\*\.)?(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const upstream = /^https?:\/\/[A-Za-z0-9.\-_:[\]]+(\/[A-Za-z0-9._~\-/]*)?$/;
const folder = /^\/[A-Za-z0-9._\-/]*$/;

export const nginxSiteName = (value) => {
    const base = typeof value === 'string' ? value.trim().replace(/\.conf$/, '') : '';
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(base)) throw fail('Use a site name such as example (letters, digits, . _ -)');
    return base;
};

export function nginxSiteConfig({ domains, kind, target }) {
    const names = typeof domains === 'string' ? domains.split(/[\s,]+/).filter(Boolean) : [];
    if (!names.length || names.length > 20 || !names.every((name) => name.length <= 253 && domain.test(name))) throw fail('Enter one or more valid domains');
    const value = typeof target === 'string' ? target.trim() : '';
    let body;
    if (kind === 'proxy') {
        if (!upstream.test(value)) throw fail('Enter an upstream URL such as http://127.0.0.1:3000');
        body = [
            '    location / {',
            '        proxy_http_version 1.1;',
            '        proxy_set_header Host $http_host;',
            '        proxy_set_header X-Real-IP $remote_addr;',
            '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
            '        proxy_set_header X-Forwarded-Proto $scheme;',
            '        proxy_set_header Upgrade $http_upgrade;',
            '        proxy_set_header Connection $http_connection;',
            `        proxy_pass ${value};`,
            '    }',
        ];
    } else if (kind === 'static') {
        if (!folder.test(value) || value.split('/').includes('..')) throw fail('Enter an absolute folder such as /var/www/example');
        body = [
            `    root ${value};`,
            '    index index.html index.htm;',
            '',
            '    location / {',
            '        try_files $uri $uri/ =404;',
            '    }',
        ];
    } else throw fail('Choose a reverse proxy or a static site');
    return ['# Created by ControlNow. Add SSL with "Set up SSL", then listen 443 ssl here.', 'server {',
        '    listen 80;', '    listen [::]:80;', `    server_name ${names.join(' ')};`, '', ...body, '}', ''].join('\n');
}
