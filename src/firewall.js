/* Python run on the host through UFW's own parser: edit one numbered rule, or export all rules. */
/* Shared helper: render a UFW rule object as the argument string `ufw` accepts. */
const UFW_EXPRESSION = String.raw`
import shlex


def expression(rule):
    args = ['route'] if rule.forward else []
    args.append(rule.action)
    if rule.interface_in:
        args += ['in', 'on', rule.interface_in]
    if rule.interface_out:
        args += ['out', 'on', rule.interface_out]
    elif rule.direction == 'out':
        args.append('out')
    if rule.logtype:
        args.append(rule.logtype)
    for keyword, address, port, app in [
        ('from', rule.src, rule.sport, rule.sapp),
        ('to', rule.dst, rule.dport, rule.dapp),
    ]:
        args += [keyword, address]
        if app:
            args += ['app', app]
        elif port != 'any':
            args += ['port', port]
    if rule.protocol != 'any' and not (rule.dapp or rule.sapp):
        args += ['proto', rule.protocol]
    if rule.comment:
        args += ['comment', rule.get_comment()]
    return ' '.join(map(shlex.quote, args))
`;

export const UFW_RULE_EDITOR = String.raw`
import gettext
import json
import os
import re
import shutil
import sys

from ufw.common import UFWError
from ufw.frontend import UFWFrontend, parse_command
from ufw.util import create_lock, release_lock

gettext.install('ufw')


${UFW_EXPRESSION}

def edit(backend, current, previous, draft):
    if expression(current) != previous:
        raise ValueError('Firewall rule changed; refresh and try again.')
    args = shlex.split(draft)
    command = args[1:] if args[:1] == ['route'] else args
    if not command or command[0] not in ('allow', 'deny', 'reject', 'limit'):
        raise ValueError('Enter an allow, deny, reject, or limit rule.')
    parsed = parse_command(['ufw'] + args)
    new = parsed.data['rule']
    family = 'v6' if current.v6 else 'v4'
    if parsed.data['iptype'] not in (family, 'both'):
        raise ValueError('Keep this rule in its original IP family.')
    new.set_v6(current.v6)
    replacements = backend.get_app_rules_from_template(new) if new.dapp or new.sapp else [new]
    if not replacements:
        raise ValueError('The application profile has no rules.')
    backend.initcaps()
    if new.action == 'limit' and not backend.caps['limit'][family[-1]]:
        raise ValueError('Rate limiting is unavailable for this IP family.')
    for rule in replacements:
        rule.normalize()
        if rule.multi and rule.protocol not in ('tcp', 'udp'):
            raise ValueError('Select TCP or UDP when specifying multiple ports.')

    slot = 'rules6' if current.v6 else 'rules'
    original = getattr(backend, slot)
    group = current.get_app_tuple()
    updated = []
    for old in original:
        if old is current:
            updated.extend(replacements)
        elif not group or old.get_app_tuple() != group:
            for rule in replacements:
                new_group = rule.get_app_tuple()
                if rule.match(old) < 1 or (new_group and old.get_app_tuple() == new_group):
                    raise ValueError('A matching firewall rule already exists.')
            updated.append(old)

    # UFW uses these backend methods for in-place updates of matching rules.
    # Native insert refuses a matching rule and delete/insert changes the live
    # policy between calls. Write once and restore the old list if reload fails.
    setattr(backend, slot, updated)
    try:
        backend._write_rules(current.v6)
        backend._reload_user_rules()
    except Exception:
        setattr(backend, slot, original)
        try:
            backend._write_rules(current.v6)
            backend._reload_user_rules()
        except Exception as rollback:
            raise ValueError('Could not restore the original firewall rules: ' + str(rollback))
        raise


try:
    # UFW's installation checks expect the CLI path even when another process
    # uses its Python frontend. Take the same lock as the packaged CLI.
    sys.argv[0] = os.path.realpath(shutil.which('ufw') or '/usr/sbin/ufw')
    lock = create_lock(lockfile='/run/ufw.lock')
    try:
        backend = UFWFrontend(False).backend
        index = int(sys.argv[1])
        current = backend.get_rule_by_number(index)
        numbered = backend.get_status(False, True)
        match = re.search(r'^\[ *' + str(index) + r'\] +(.+)$', numbered, re.MULTILINE)
        if current is None or match is None or match[1].rstrip() != sys.argv[2]:
            raise ValueError('Firewall rule changed; refresh and try again.')
        if len(sys.argv) == 3:
            print(json.dumps({'expression': expression(current)}))
        else:
            edit(backend, current, sys.argv[3], sys.argv[4])
    finally:
        release_lock(lock)
except (UFWError, ValueError, OSError) as exc:
    sys.exit(str(exc))
`;

/* Print one `ufw` rule expression per line for every user rule, IPv4 then IPv6 (kept explicit, never merged). */
export const UFW_RULE_EXPORT = String.raw`
import gettext
import os
import shutil
import sys

from ufw.common import UFWError
from ufw.frontend import UFWFrontend

${UFW_EXPRESSION}
gettext.install('ufw')

try:
    sys.argv[0] = os.path.realpath(shutil.which('ufw') or '/usr/sbin/ufw')
    backend = UFWFrontend(False).backend
    for rule in backend.rules + backend.rules6:
        print(expression(rule))
except (UFWError, OSError) as exc:
    sys.exit(str(exc))
`;
