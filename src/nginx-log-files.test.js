import assert from 'node:assert/strict';
import test from 'node:test';
import { nginxLogFiles } from './nginx-log-files.js';

test('finds static log paths across dumped files and uses the Nginx build prefix', () => {
    const config = `
        # configuration file /etc/nginx/nginx.conf:
        error_log logs/error.log warn;
        # access_log /var/log/disabled.log;
        http {
            log_format example 'literal; access_log /var/log/format.log; #';
            access_log off;
            access_log syslog:server=localhost;
            access_log logs/$server_name.log;
        }
        # configuration file /etc/nginx/conf.d/site.conf:
        server {
            access_log
                "/var/log/site's access.log" example;
            error_log "/var/log/site's access.log";
            access_log "/var/log/a;#b.log";
            error_log stderr;
            error_log memory:32m;
        }
    `;
    const version = `configure arguments: --prefix='/opt/nginx server' --http-log-path=/var/log/default-access.log`;
    assert.deepEqual(nginxLogFiles(version, config), [
        { path: '/opt/nginx server/logs/error.log', types: ['Error'] },
        { path: "/var/log/site's access.log", types: ['Access', 'Error'] },
        { path: '/var/log/a;#b.log', types: ['Access'] },
        { path: '/var/log/default-access.log', types: ['Access'] },
        { path: '/var/log/nginx/access.log', types: ['Access'] },
        { path: '/var/log/nginx/error.log', types: ['Error'] },
    ]);
});
