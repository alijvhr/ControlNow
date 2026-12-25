/* Contract: validate VM hardware changes and apply them with virsh/qemu-img; runs in the app and in Node (no DOM). */
const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const escapeXml = (value) => value.replace(/[&<>'"]/g, (c) => `&#${c.charCodeAt(0)};`);
const match = (value, pattern, label) => {
    if (typeof value !== 'string' || !pattern.test(value)) throw invalid(`Invalid ${label}`);
    return value;
};
const integer = (value, min, max, label) => {
    if (!Number.isInteger(value) || value < min || value > max) throw invalid(`${label} must be a whole number from ${min} to ${max}`);
    return value;
};
const choice = (value, options, label) => {
    if (!options.includes(value)) throw invalid(`Invalid ${label}`);
    return value;
};
const domainName = (value) => match(value, /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/, 'name');
const targetName = (value) => match(value, /^[a-z][a-z0-9]{0,15}$/, 'disk target');
const filePath = (value) => {
    if (typeof value !== 'string' || !value.startsWith('/') || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value))
        throw invalid('Enter an absolute file path');
    return value;
};
const macAddress = (value) => {
    match(value, /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/, 'MAC address');
    if (parseInt(value.slice(0, 2), 16) % 2) throw invalid('Invalid MAC address: it must be unicast');
    return value.toLowerCase();
};
const netSettings = ({ type, source, model }) => ({
    type: choice(type, ['network', 'bridge'], 'interface type'),
    source: type === 'bridge'
        ? match(source, /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,14}$/, 'bridge name')
        : match(source, /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$/, 'network name'),
    model: match(model, /^[a-z0-9][a-z0-9_-]{0,31}$/, 'interface model'),
});

/* Shell prelude: `v` runs virsh or stops with its message; `live` says the persistent half already succeeded. */
const prelude = (domain) => `export LC_ALL=C
d=${quote(domain)}
fail() { printf '%s\\n' "$*" >&2; exit 1; }
v() { o=$(virsh "$@" 2>&1) || fail "$o"; }
live() { o=$(virsh "$@" 2>&1) || fail "Saved to the persistent configuration, but applying it to the running VM failed: $o"; }
state=$(virsh domstate --domain "$d") || exit
case $state in running|blocked|paused|'in shutdown'|pmsuspended) active=1 ;; *) active= ;; esac`;
const LATER = 'takes effect after the VM is fully shut down and started';
// Prints the <disk> element with the given target from the domain XML on stdin.
const DISK_BLOCK = `awk -v t="target dev='$t'" '/<disk /{b="";f=1} f{b=b $0 "\\n"} /<\\/disk>/{if(index(b,t))printf "%s",b;f=0}'`;
// Source of target $t in the domain; extra arguments go to domblklist.
const SOURCE_OF = `source_of() { virsh domblklist --domain "$d" --details "$@" | sed -n "s/^ *[^ ]\\{1,\\} \\{1,\\}[^ ]\\{1,\\} \\{1,\\}$t \\{1,\\}//p"; }`;

const readConfig = async (run, domain) => {
    const { output } = await run(`${prelude(domain)}
x=$(virsh dumpxml --inactive --security-info --domain "$d") || exit
printf '%s\\036' "$x"
printf %s "$x" | sha256sum | cut -d' ' -f1
printf '\\036%s\\036' "$state"
virsh dominfo --domain "$d" | sed -n 's/^Autostart: *//p'
printf '\\036'; virsh net-list --all --name 2>/dev/null
printf '\\036'; virsh nodeinfo 2>/dev/null
printf '\\036'; virsh domblkinfo --domain "$d" --all 2>/dev/null
printf '\\036'`);
    const [xml, hash, state, autostart, networks = '', node = '', blocks = ''] = output.split('\x1e');
    const number = (pattern) => Number(pattern.exec(node)?.[1]) || null;
    return {
        xml,
        hash: hash.trim(),
        state: state.trim(),
        autostart: autostart.trim() === 'enable',
        networks: networks.split('\n').map((line) => line.trim()).filter(Boolean),
        hostCpus: number(/^CPU\(s\):\s*(\d+)/m),
        hostMemory: Math.floor((number(/^Memory size:\s*(\d+)/m) ?? 0) / 1024) || null,
        capacities: Object.fromEntries([...blocks.matchAll(/^\s*([a-z][a-z0-9]*)\s+(\d+)\s/gm)].map((m) => [m[1], Number(m[2])])),
    };
};

const cpuScript = (body) => {
    const maximum = integer(body.maximum, 1, 4096, 'Maximum vCPUs');
    const count = integer(body.count, 1, maximum, 'vCPUs');
    const setMax = `v setvcpus --domain "$d" --count ${maximum} --maximum --config`;
    const setNow = `v setvcpus --domain "$d" --count ${count} --config`;
    // The current count may never exceed the maximum, so the order depends on the direction.
    return `old=$(virsh vcpucount --domain "$d" --maximum --config) || exit
if [ ${maximum} -ge "$old" ]; then
    ${setMax}; ( ${setNow} ) || fail 'Only the maximum was changed; the vCPU count was not.'
else
    ${setNow}; ( ${setMax} ) || fail 'Only the vCPU count was changed; the maximum was not.'
fi
[ -n "$active" ] || { echo 'CPU settings saved.'; exit 0; }
max=$(virsh vcpucount --domain "$d" --maximum --live) || fail 'Saved, but the running VM could not be checked.'
now=$(virsh vcpucount --domain "$d" --active --live) || fail 'Saved, but the running VM could not be checked.'
if [ ${count} -gt "$max" ]; then echo 'Saved. The new vCPU count ${LATER}.'; exit 0; fi
[ ${count} -eq "$now" ] || live setvcpus --domain "$d" --count ${count} --live
if [ ${maximum} -ne "$max" ]; then echo 'vCPU count applied. The new maximum ${LATER}.'; else echo 'CPU settings applied.'; fi`;
};

const memoryScript = (body) => {
    const maximum = integer(body.maximum, 16, 67108864, 'Maximum memory (MiB)');
    const memory = integer(body.memory, 16, maximum, 'Memory (MiB)');
    const setMax = `v setmaxmem --domain "$d" --size ${maximum * 1024} --config`;
    const setNow = `v setmem --domain "$d" --size ${memory * 1024} --config`;
    const maxOf = (flags) => `virsh dumpxml ${flags} --domain "$d" | sed -n "s|^ *<memory unit='KiB'[^>]*>\\([0-9]*\\)</memory>.*|\\1|p"`;
    return `old=$(${maxOf('--inactive')})
[ -n "$old" ] || fail 'The current memory size could not be read.'
if [ ${maximum * 1024} -ge "$old" ]; then
    ${setMax}; ( ${setNow} ) || fail 'Only the maximum was changed; the memory size was not.'
else
    ${setNow}; ( ${setMax} ) || fail 'Only the memory size was changed; the maximum was not.'
fi
[ -n "$active" ] || { echo 'Memory settings saved.'; exit 0; }
max=$(${maxOf('')})
[ -n "$max" ] || fail 'Saved, but the running VM could not be checked.'
if [ ${memory * 1024} -gt "$max" ]; then echo 'Saved. The new memory size ${LATER}.'; exit 0; fi
live setmem --domain "$d" --size ${memory * 1024} --live
echo 'Memory requested from the running guest (needs its balloon driver).'
[ ${maximum * 1024} -eq "$max" ] || echo 'The new maximum ${LATER}.'`;
};

const resizeScript = (body) => {
    const target = targetName(body.target);
    const bytes = integer(body.size, 1, 1048576, 'Disk size (GiB)') * 1073741824;
    return `t=${quote(target)}
${SOURCE_OF}
block=$(virsh dumpxml --domain "$d" | ${DISK_BLOCK})
[ -n "$block" ] || fail "No disk $t in this VM."
case $block in *"<disk type='file' device='disk'"*) ;; *) fail 'Only file-backed disks can be resized (not CD-ROM, LVM or network disks).' ;; esac
path=$(source_of)
[ -n "$path" ] && [ "$path" != - ] || fail 'This disk has no image file.'
format=$(printf '%s' "$block" | sed -n "s/.*<driver [^>]*type='\\([a-z0-9]*\\)'.*/\\1/p")
case $format in raw|qcow2) ;; *) fail 'Only raw and qcow2 images can be resized.' ;; esac
if [ -n "$active" ]; then
    current=$(virsh domblkinfo --domain "$d" --device "$t" | sed -n 's/^Capacity: *//p')
else
    [ "$state" = 'shut off' ] || fail "The VM is $state; shut it down first."
    virsh dominfo --domain "$d" | grep -q '^Managed save: *yes' && fail 'The VM has a saved memory state. Start and shut it down first.'
    current=$(qemu-img info -f "$format" --output=json "$path" | sed -n 's/^ \\{0,4\\}"virtual-size": *\\([0-9]*\\).*/\\1/p' | tail -n 1)
fi
[ -n "$current" ] || fail 'The current disk size could not be read.'
[ ${bytes} -ne "$current" ] || fail 'The disk already has that size.'
shrink=
if [ ${bytes} -lt "$current" ]; then
    ${body.shrink === true ? ':' : "fail 'That is smaller than the current disk. Shrinking must be confirmed.'"}
    [ -z "$active" ] || fail 'Shut the VM down before shrinking a disk.'
    shrink=--shrink
fi
if [ -n "$active" ]; then
    v blockresize --domain "$d" --path "$t" --size ${bytes}B
    echo 'Disk grown. Extend the partition and filesystem inside the guest.'
else
    o=$(qemu-img resize -f "$format" $shrink "$path" ${bytes} 2>&1) || fail "$o"
    echo 'Disk resized.'
fi`;
};

const addDiskScript = (body) => {
    const bus = choice(body.bus, ['virtio', 'scsi', 'sata', 'usb'], 'disk bus');
    const format = choice(body.format, ['qcow2', 'raw'], 'disk format');
    const create = !body.source;
    const path = filePath(create ? body.path : body.source);
    const size = create ? integer(body.size, 1, 1048576, 'Disk size (GiB)') : 0;
    const readonly = body.readonly === true ? ' --mode readonly' : '';
    const prefix = bus === 'virtio' ? 'vd' : 'sd';
    const attach = `virsh attach-disk --domain "$d" --source "$path" --target "$t" --targetbus ${bus} --driver qemu --subdriver ${format} --sourcetype "$kind"${readonly}`;
    // shortcut: targets stop at 'z', add two-letter names if a VM ever needs more than 26 disks on one bus.
    return `path=${quote(path)}
listed=$({ virsh domblklist --domain "$d" --details --inactive; virsh domblklist --domain "$d" --details; }) || fail 'The VM disks could not be listed.'
printf '%s\\n' "$listed" | sed 's/^ *[^ ]* *[^ ]* *[^ ]* *//' | grep -qxF -- "$path" && fail 'That file is already attached to this VM.'
t=
for l in a b c d e f g h i j k l m n o p q r s t u v w x y z; do
    printf '%s\\n' "$listed" | awk -v t="${prefix}$l" '$3 == t { found = 1 } END { exit !found }' || { t=${prefix}$l; break; }
done
[ -n "$t" ] || fail 'No free disk target on this bus.'
kind=file
${create ? `[ ! -e "$path" ] && [ ! -L "$path" ] || fail 'That file already exists.'
trap 'rm -f -- "$path"' EXIT
trap 'exit 1' HUP INT TERM
o=$(qemu-img create -f ${format} "$path" ${size}G 2>&1) || fail "$o"` : `if [ -b "$path" ]; then kind=block; elif [ ! -f "$path" ]; then fail 'The disk file does not exist on the host.'; fi`}
o=$(${attach} --config 2>&1) || fail "$o"
trap - EXIT
if [ -z "$active" ]; then echo "Disk $t added."
${bus === 'sata' ? `else echo "Disk $t saved. SATA disks cannot be hot-plugged, so it ${LATER}."` : `else
    o=$(${attach} --live 2>&1) || fail "Disk $t was saved to the persistent configuration, but attaching it to the running VM failed: $o"
    echo "Disk $t added."`}
fi`;
};

const removeDiskScript = (body) => `t=${quote(targetName(body.target))}
${SOURCE_OF}
on() { virsh domblklist --domain "$d" --details "$@" | awk -v t="$t" '$3 == t { found = 1 } END { exit !found }'; }
on --inactive || fail "No disk $t in the persistent configuration."
saved=$(source_of --inactive)
hot=
if [ -n "$active" ] && on && [ "$(source_of)" = "$saved" ]; then
    hot=1
    virsh dumpxml --domain "$d" | ${DISK_BLOCK} | grep -Eq "bus='(sata|ide|fdc)'" && hot=
fi
v detach-disk --domain "$d" --target "$t" --config
if [ -z "$active" ]; then echo 'Disk detached. The image file was kept.'
elif [ -n "$hot" ]; then
    live detach-disk --domain "$d" --target "$t" --live
    echo 'Detach requested from the running VM. The image file was kept.'
else echo 'Disk removed from the configuration; the image file was kept. The removal ${LATER}.'
fi`;

const mediaScript = (body) => {
    const target = targetName(body.target);
    const source = body.source == null ? null : filePath(body.source);
    const change = (flag) => source === null
        ? `if [ -n "$(source_of ${flag === '--config' ? '--inactive' : ''} | sed 's/^-$//')" ]; then ${flag === '--config' ? 'v' : 'live'} change-media --domain "$d" --path "$t" --eject ${flag}; fi`
        : `${flag === '--config' ? 'v' : 'live'} change-media --domain "$d" --path "$t" --source ${quote(source)} --update ${flag}`;
    return `t=${quote(target)}
${SOURCE_OF}
case $(virsh dumpxml --inactive --domain "$d" | ${DISK_BLOCK}) in *"device='cdrom'"*) ;; *) fail "$t is not a CD-ROM drive." ;; esac
${source === null ? '' : `[ -f ${quote(source)} ] || fail 'The ISO file does not exist on the host.'`}
${change('--config')}
if [ -n "$active" ]; then
    ${change('--live')}
fi
echo '${source === null ? 'Media ejected.' : 'Media inserted.'}'`;
};

const interfaceOf = (xml, mac) => (/<devices>[\s\S]*<\/devices>/.exec(xml)?.[0].match(/<interface [\s\S]*?<\/interface>/g) ?? [])
    .find((block) => block.toLowerCase().includes(`<mac address='${mac}'`));
const setElement = (block, tag, element) => {
    const found = new RegExp(`<${tag}\\b[^>]*?(/>|>[\\s\\S]*?</${tag}>)`);
    return found.test(block) ? block.replace(found, () => element) : block.replace('</interface>', () => `${element}</interface>`);
};
const currentSource = (block) => ({
    type: /<interface type='([^']*)'/.exec(block)?.[1],
    source: /<source\b[^>]*?\s(?:network|bridge)='([^']*)'/.exec(block)?.[1],
});
const rewire = (block, { type, source }, link) => {
    const current = currentSource(block);
    let next = setElement(block, 'link', `<link state='${link}'/>`);
    // An unchanged source keeps its portgroup and other attributes.
    if (current.type === type && current.source === source) return next;
    next = next.replace(/<interface type='[^']*'/, () => `<interface type='${type}'`);
    return setElement(next, 'source', `<source ${type}='${escapeXml(source)}'/>`);
};

const changeInterface = async (run, domain, body) => {
    const mac = macAddress(body.mac);
    const update = body.action === 'vm.net.update';
    const settings = update ? netSettings(body) : null;
    const link = update ? choice(body.link, ['up', 'down'], 'link state') : null;
    const { output } = await run(`${prelude(domain)}
printf '%s\\036' "$active"
virsh dumpxml --inactive --domain "$d" || exit
printf '\\036'
if [ -n "$active" ]; then virsh dumpxml --domain "$d" || exit; fi
printf '\\036'`);
    const [active, config, running] = output.split('\x1e');
    const saved = interfaceOf(config, mac);
    if (!saved) throw invalid('That network interface is no longer in the configuration. Reload and try again.');
    const hot = active.trim() ? interfaceOf(running, mac) : null;
    const apply = (verb, block, flag, onFail) => run(`${prelude(domain)}
f=$(mktemp) || exit
trap 'rm -f "$f"' EXIT
cat > "$f"
o=$(virsh ${verb}-device --domain "$d" --file "$f" ${flag} 2>&1) || fail ${onFail}"$o"`, block);
    const liveFailed = quote('Saved to the persistent configuration, but applying it to the running VM failed: ');
    if (!update) {
        await apply('detach', saved, '--config', '');
        if (hot) await apply('detach', hot, '--live', liveFailed);
        return { message: hot ? 'Removal requested from the running VM.' : active.trim() ? 'Interface removed from the configuration.' : 'Interface removed.' };
    }
    const model = `<model type='${settings.model}'/>`;
    const modelChanged = /<model type='([^']*)'/.exec(saved)?.[1] !== settings.model;
    const next = rewire(saved, settings, link);
    await apply('update', modelChanged ? setElement(next, 'model', model) : next, '--config', '');
    if (!active.trim()) return { message: 'Interface saved.' };
    if (!hot) return { message: `Saved. The change ${LATER}.` };
    const was = currentSource(hot);
    const changed = was.type !== settings.type || was.source !== settings.source || (/<link state='([^']*)'/.exec(hot)?.[1] ?? 'up') !== link;
    if (changed) await apply('update', rewire(hot, settings, link), '--live', liveFailed);
    if (/<model type='([^']*)'/.exec(hot)?.[1] !== settings.model)
        return { message: `${changed ? 'Source and link applied. ' : 'Saved. '}The model ${LATER}.` };
    return { message: 'Interface applied.' };
};

const addInterfaceScript = (body) => {
    const { type, source, model } = netSettings(body);
    const random = () => Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
    const mac = body.mac ? macAddress(body.mac) : `52:54:00:${random()}:${random()}:${random()}`;
    const attach = `virsh attach-interface --domain "$d" --type ${type} --source ${quote(source)} --model ${model} --mac ${mac}`;
    return `listed=$({ virsh domiflist --domain "$d" --inactive; virsh domiflist --domain "$d"; }) || fail 'The VM interfaces could not be listed.'
printf '%s' "$listed" | grep -qiF ${mac} && fail 'This VM already has that MAC address.'
o=$(${attach} --config 2>&1) || fail "$o"
if [ -n "$active" ]; then
    o=$(${attach} --live 2>&1) || fail "Saved to the persistent configuration, but attaching to the running VM failed: $o"
fi
echo 'Interface added.'`;
};

// Name and UUID of the root <domain>; a real tokenizer so comments or attributes cannot fake them.
const domainIdentity = (xml) => {
    const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w.:-]*)(?:\s+[\w.:-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*(\/?)>|[^<]+|(<)/g;
    const found = { name: [], uuid: [] };
    const stack = [];
    let text = null;
    for (const [whole, closing, tag, selfClosing, stray] of xml.matchAll(token)) {
        if (stray) throw invalid('The XML is not well formed.');
        const wanted = stack.length === 2 && stack[0] === 'domain' && Object.hasOwn(found, stack[1]);
        if (!tag) {
            if (wanted) text += whole;
        } else if (closing) {
            if (stack.at(-1) !== tag) throw invalid('The XML is not well formed.');
            if (wanted) found[tag].push(text.trim());
            stack.pop();
        } else {
            if (wanted || (!stack.length && tag !== 'domain')) throw invalid('The XML must describe one <domain>.');
            if (selfClosing) {
                if (stack.length === 1 && Object.hasOwn(found, tag)) found[tag].push('');
            } else {
                stack.push(tag);
                text = '';
            }
        }
    }
    if (stack.length || found.name.length !== 1 || found.uuid.length !== 1) throw invalid('The XML needs exactly one <name> and one <uuid>.');
    return { name: found.name[0], uuid: found.uuid[0] };
};

const defineScript = (domain, body) => {
    const { xml } = body;
    if (typeof xml !== 'string' || xml.length > 524288 || xml.includes('\0')) throw invalid('Invalid XML');
    const hash = match(body.hash, /^[0-9a-f]{64}$/, 'configuration hash');
    const identity = domainIdentity(xml);
    if (identity.name !== domain) throw invalid('Renaming is not supported here: <name> must stay unchanged.');
    const uuid = match(identity.uuid.toLowerCase(), /^[0-9a-f-]{32,36}$/, 'UUID');
    return `[ "$(virsh domuuid --domain "$d")" = ${uuid} ] || fail '<uuid> differs from this VM.'
x=$(virsh dumpxml --inactive --security-info --domain "$d") || exit
[ "$(printf %s "$x" | sha256sum | cut -d' ' -f1)" = ${hash} ] || fail 'The configuration changed on the host. Reload it and apply your edit again.'
f=$(mktemp) || exit
trap 'rm -f "$f"' EXIT
cat > "$f"
v define --file "$f" --validate
if [ -n "$active" ]; then echo 'Configuration saved. It ${LATER}.'; else echo 'Configuration saved.'; fi`;
};

export const vmHardwareOperation = async (profile, body, command) => {
    const run = (script, stdin) => command(profile, script, 120000, stdin);
    const domain = domainName(body.name);
    let script;
    switch (body.action) {
        case 'vm.config':
            return readConfig(run, domain);
        case 'vm.net.update':
        case 'vm.net.remove':
            return changeInterface(run, domain, body);
        case 'vm.cpu': script = cpuScript(body); break;
        case 'vm.memory': script = memoryScript(body); break;
        case 'vm.autostart': {
            if (typeof body.enabled !== 'boolean') throw invalid('Invalid autostart setting');
            script = `v autostart --domain "$d"${body.enabled ? '' : ' --disable'}\necho 'Autostart ${body.enabled ? 'enabled' : 'disabled'}.'`;
            break;
        }
        case 'vm.disk.resize': script = resizeScript(body); break;
        case 'vm.disk.add': script = addDiskScript(body); break;
        case 'vm.disk.remove': script = removeDiskScript(body); break;
        case 'vm.media': script = mediaScript(body); break;
        case 'vm.net.add': script = addInterfaceScript(body); break;
        case 'vm.define': script = defineScript(domain, body); break;
        default:
            throw invalid('Unknown VM operation.');
    }
    const { output } = await run(`${prelude(domain)}\n${script}`, body.action === 'vm.define' ? body.xml : undefined);
    return { message: output.trim() };
};
