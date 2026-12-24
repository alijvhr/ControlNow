import assert from 'node:assert/strict';
import test from 'node:test';
import { buildUfwImport, buildUfwRule, parseUfwImport } from './firewall-rule.js';

const lock = "exec 9</etc/ufw; flock -x 9 && ";
test('builds the simple port rule and the full form with quoting', () => {
    assert.equal(buildUfwRule({ to_port: 443, protocol: 'tcp' }),
        `${lock}'ufw' 'allow' 'proto' 'tcp' 'from' 'any' 'to' 'any' 'port' '443'`);
    assert.equal(
        buildUfwRule({ action_type: 'limit', protocol: 'udp', from: '10.0.0.0/8', from_port: '1000:2000', to: '2001:db8::1', to_port: '53,67' }),
        `${lock}'ufw' 'limit' 'proto' 'udp' 'from' '10.0.0.0/8' 'port' '1000:2000' 'to' '2001:db8::1' 'port' '53,67'`);
});

test('rejects invalid fields', () => {
    for (const bad of [
        { action_type: 'allow; id' }, { protocol: 'icmp' }, { from: '1.2.3.256' }, { from: '1.2.3.4/33' },
        { to: '::1/129' }, { to: '1.2.3.4; reboot' }, { to: 'a:b:c' }, { to: '1::2::3' }, { to_port: 0, protocol: 'tcp' },
        { to_port: 65536, protocol: 'tcp' }, { to_port: '80', from_port: '1;2', protocol: 'tcp' },
        { to_port: '80:70', protocol: 'tcp' }, { to_port: '80:90' }, { to_port: '80,81', protocol: 'any' },
    ]) assert.throws(() => buildUfwRule(bad), undefined, JSON.stringify(bad));
    assert.ok(buildUfwRule({ from: '::1' }));
});

test('parses exported lines, skips blanks and comments, and rejects non-rules', () => {
    const [route, comment, ...bad] = parseUfwImport(
        "# saved\n\nroute allow in on br-+ from 0.0.0.0/0 to 0.0.0.0/0\nallow from ::/0 to ::/0 port 80 comment 'it'\"'\"'s; ok'\n" +
        "delete allow 22\nallow 'unterminated\n--force allow 22\nallow --dry-run\nenable\nallow \\x",
    );
    assert.deepEqual(route.args, ['route', 'allow', 'in', 'on', 'br-+', 'from', '0.0.0.0/0', 'to', '0.0.0.0/0']);
    assert.equal(comment.args.at(-1), "it's; ok");
    assert.equal(bad.length, 6);
    assert.ok(bad.every((item) => item.error && !item.args), JSON.stringify(bad));
});

test('builds a quoted import command that never passes the raw line to the shell', () => {
    assert.equal(buildUfwImport("allow to any port 80 comment 'a; id'"), `${lock}ufw 'allow' 'to' 'any' 'port' '80' 'comment' 'a; id'`);
    assert.throws(() => buildUfwImport('allow 22; reboot\u0000'));
    assert.throws(() => buildUfwImport('reset'));
});
