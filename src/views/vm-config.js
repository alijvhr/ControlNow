/* Contract: edit one libvirt VM's hardware in a sheet; every change goes through ctx.operate and reloads the configuration. */
import './vm-config.css';
import { el } from './kit.js';

const messageOf = (error) => error?.message ?? String(error);
const gib = (bytes) => Math.round((bytes / 1073741824) * 100) / 100;
const wrap = (label, control) => el('label', { class: 'fld' }, el('span', { text: label }), control);
const input = (label, name, attrs = {}) => wrap(label, el('input', { class: 'in', name, autocomplete: 'off', spellcheck: 'false', ...attrs }));
const number = (label, name, value, min = 1) => input(label, name, { type: 'number', min, step: 1, required: true, value });
const select = (label, name, options, value) => {
    const node = el('select', { class: 'in', name }, ...options.map((option) => el('option', { value: option, text: option })));
    if (options.includes(value)) node.value = value;
    return wrap(label, node);
};
const button = (text, value, cls = '') => el('button', { type: 'submit', class: `btn ${cls}`.trim(), value, text });
const acts = (...buttons) => el('div', { class: 'vmcfg-acts vmcfg-wide' }, ...buttons);
const note = (text) => el('p', { class: 'dim', text });

const parseDomain = (xml) => {
    const root = new DOMParser().parseFromString(xml, 'application/xml').documentElement;
    const all = (parent, selector) => [...parent.querySelectorAll(selector)];
    const one = (selector, attribute, parent = root) => {
        const node = parent.querySelector(selector);
        return (attribute ? node?.getAttribute(attribute) : node?.textContent) ?? '';
    };
    const vcpus = one(':scope > vcpu');
    return {
        vcpus: Number(one(':scope > vcpu', 'current') || vcpus),
        maxVcpus: Number(vcpus),
        // libvirt always reports these in KiB.
        memory: Math.floor(Number(one(':scope > currentMemory') || one(':scope > memory')) / 1024),
        maxMemory: Math.floor(Number(one(':scope > memory')) / 1024),
        disks: all(root, ':scope > devices > disk').map((disk) => ({
            device: disk.getAttribute('device') ?? 'disk',
            type: disk.getAttribute('type'),
            format: one(':scope > driver', 'type', disk),
            source: ['file', 'dev', 'name', 'volume'].map((key) => one(':scope > source', key, disk)).find(Boolean) ?? '',
            target: one(':scope > target', 'dev', disk),
            bus: one(':scope > target', 'bus', disk),
            readonly: Boolean(disk.querySelector(':scope > readonly')),
        })),
        interfaces: all(root, ':scope > devices > interface').map((nic) => {
            const type = nic.getAttribute('type');
            return {
                type,
                mac: one(':scope > mac', 'address', nic),
                source: one(':scope > source', type, nic) || one(':scope > source', 'dev', nic),
                model: one(':scope > model', 'type', nic),
                link: one(':scope > link', 'state', nic) || 'up',
            };
        }),
    };
};

export const openVmHardware = (name, ctx) => {
    const status = el('p', { role: 'status', hidden: true });
    const error = el('p', { class: 'v-err', role: 'alert', hidden: true });
    const sections = el('fieldset', { class: 'vmcfg-sec' }, note('Loading VM hardware…'));
    const root = el('div', { class: 'v-view v-vmcfg' }, el('div', { class: 'page' }, status, error, sections));
    const sheet = ctx.ui.openSheet({ title: name, subtitle: 'Edit hardware', icon: 'settings-2', kind: 'full', body: root });
    const alive = () => ctx.alive() && sheet.element.open;
    const report = (node, text) => { node.textContent = text; node.hidden = !text; };
    let draft = null;

    const load = async () => {
        try {
            const config = await ctx.operate({ action: 'vm.config', name });
            if (alive()) render(config);
        } catch (cause) {
            if (!alive()) return;
            report(error, `Could not load VM hardware: ${messageOf(cause)}`);
            const retry = el('button', { type: 'button', class: 'btn', text: 'Retry' });
            retry.addEventListener('click', () => { report(error, ''); load(); });
            sections.replaceChildren(retry);
        }
    };

    const apply = async (body, key) => {
        if (sections.disabled) return false;
        sections.disabled = true;
        report(status, '');
        report(error, '');
        let done = false;
        try {
            const { message } = await ctx.operate({ name, ...body });
            done = true;
            if (alive()) {
                report(status, message);
                ctx.ui.toast(message);
                ctx.changed();
            }
        } catch (cause) {
            if (alive()) {
                report(error, messageOf(cause));
                ctx.ui.toast(messageOf(cause));
            }
        }
        if (!alive()) return done;
        if (done && body.action === 'vm.define') draft = null;
        // A rejected XML edit stays on screen to be fixed; other changes reload even after a partial failure.
        if (done || body.action !== 'vm.define') await load();
        sections.disabled = false;
        sections.querySelector(`[data-vm-form="${CSS.escape(key)}"] :is(button, input, select, textarea)`)?.focus();
        (error.hidden ? status : error).scrollIntoView({ block: 'nearest' });
        return done;
    };

    const form = (key, submit, ...children) => {
        const node = el('form', { class: 'vmcfg-item', 'data-vm-form': key }, ...children);
        node.addEventListener('submit', async (event) => {
            event.preventDefault();
            const values = Object.fromEntries(new FormData(node));
            const body = await submit(values, event.submitter?.value, node);
            if (body && alive()) apply(body, key);
        });
        return node;
    };
    const card = (title, ...children) => el('section', { class: 'card' }, el('h3', { text: title }), ...children);
    const confirm = (title, message, confirmLabel, typed) => ctx.ui.confirmAction({ title, message, confirmLabel, typed });

    const diskForm = (disk, capacity) => {
        const resizable = disk.device === 'disk' && disk.type === 'file' && ['raw', 'qcow2'].includes(disk.format);
        const current = capacity ? gib(capacity) : null;
        return form(`disk-${disk.target}`, async (values, action) => {
            if (action === 'remove') {
                return await confirm(`Detach ${disk.target}?`, `The disk is detached from the VM. The file is kept on the host: ${disk.source || 'none'}`, 'Detach')
                    ? { action: 'vm.disk.remove', target: disk.target }
                    : null;
            }
            const size = Number(values.size);
            const shrink = capacity != null && size * 1073741824 < capacity;
            if (shrink && !await confirm(`Shrink ${disk.target}?`, `Shrinking from ${current} GiB to ${size} GiB permanently destroys everything past the new end. Shrink the filesystem and partitions inside the guest first and keep a backup.`, 'Shrink disk', name)) return null;
            return { action: 'vm.disk.resize', target: disk.target, size, shrink };
        },
        note(`${disk.target} · ${disk.bus} · ${disk.format || disk.type}${current ? ` · ${current} GiB` : ''}${disk.readonly ? ' · read-only' : ''} · ${disk.source || 'no source'}`),
        resizable && number(`New size for ${disk.target} (GiB)`, 'size', current ? Math.ceil(current) : ''),
        acts(resizable && button('Resize', 'resize', 'pri'), button('Detach', 'remove', 'dng')));
    };

    const addDiskForm = () => {
        const path = input('Image path on the host', 'path', { required: true, placeholder: '/var/lib/libvirt/images/data.qcow2' });
        const size = number('Size (GiB)', 'size', 10);
        const mode = select('Source', 'mode', ['new image', 'existing file'], 'new image');
        mode.addEventListener('change', () => {
            const creating = mode.querySelector('select').value === 'new image';
            size.hidden = !creating;
            size.querySelector('input').disabled = !creating;
        });
        return form('disk-add', (values) => ({
            action: 'vm.disk.add',
            bus: values.bus,
            format: values.format,
            readonly: values.readonly === 'on',
            ...(values.mode === 'new image' ? { path: values.path, size: Number(values.size) } : { source: values.path }),
        }),
        el('p', {}, el('b', { text: 'Add disk' })), mode, path, size,
        select('Format', 'format', ['qcow2', 'raw'], 'qcow2'), select('Bus', 'bus', ['virtio', 'scsi', 'sata', 'usb'], 'virtio'),
        el('label', { class: 'chk' }, el('input', { type: 'checkbox', name: 'readonly' }), 'Read-only'),
        acts(button('Add disk', 'add', 'pri')));
    };

    const mediaForm = (drive) => form(`media-${drive.target}`, async (values, action) => {
        if (action === 'eject') return await confirm(`Eject ${drive.target}?`, 'The guest loses access to this media.', 'Eject') ? { action: 'vm.media', target: drive.target, source: null } : null;
        return { action: 'vm.media', target: drive.target, source: values.source };
    },
    input(`ISO path for ${drive.target}`, 'source', { required: true, value: drive.source }),
    acts(button('Insert', 'insert', 'pri'), drive.source && el('button', { type: 'submit', class: 'btn', value: 'eject', text: 'Eject', formnovalidate: true })));

    const netFields = (nic, networks) => {
        const source = input('Network or bridge name', 'source', { required: true, value: nic.source, list: nic.type === 'network' ? 'vmcfg-networks' : null });
        const type = select('Type', 'type', ['network', 'bridge'], nic.type);
        type.addEventListener('change', () => {
            const field = source.querySelector('input');
            if (type.querySelector('select').value === 'network') field.setAttribute('list', 'vmcfg-networks');
            else field.removeAttribute('list');
        });
        const models = ['virtio', 'e1000', 'e1000e', 'rtl8139'];
        if (nic.model && !models.includes(nic.model)) models.push(nic.model);
        return [type, source, select('Model', 'model', models, nic.model)];
    };

    const netForm = (nic, networks) => {
        const editable = ['network', 'bridge'].includes(nic.type);
        return form(`net-${nic.mac}`, async (values, action) => {
            if (action === 'remove') {
                return await confirm(`Remove interface ${nic.mac}?`, 'The VM loses this network interface.', 'Remove') ? { action: 'vm.net.remove', mac: nic.mac } : null;
            }
            return { action: 'vm.net.update', mac: nic.mac, ...values };
        },
        note(`${nic.mac} · ${nic.type}${editable ? '' : ` · ${nic.source} · edit this type in Advanced XML`}`),
        ...(editable ? [...netFields(nic, networks), select('Link', 'link', ['up', 'down'], nic.link)] : []),
        acts(editable && button('Apply', 'apply', 'pri'), el('button', { type: 'submit', class: 'btn dng', value: 'remove', text: 'Remove', formnovalidate: true })));
    };

    const render = (config) => {
        const domain = parseDomain(config.xml);
        const disks = domain.disks.filter((disk) => disk.device !== 'cdrom');
        const drives = domain.disks.filter((disk) => disk.device === 'cdrom');
        const xml = el('textarea', { class: 'in vmcfg-wide', name: 'xml', spellcheck: 'false', 'aria-label': 'Domain XML' });
        xml.value = draft?.xml ?? config.xml;
        // The hash stays with the edited text, so an edit based on an older configuration is refused.
        const hash = draft?.hash ?? config.hash;
        xml.addEventListener('input', () => { draft = { xml: xml.value, hash }; });
        const discard = el('button', { type: 'button', class: 'btn', text: 'Discard edits' });
        discard.addEventListener('click', () => { draft = null; report(error, ''); load(); });
        sections.replaceChildren(
            note(`State: ${config.state}. Shown values are the saved configuration.`),
            card('CPU', form('cpu', (values) => ({ action: 'vm.cpu', count: Number(values.count), maximum: Number(values.maximum) }),
                note(`Current: ${domain.vcpus} of ${domain.maxVcpus} vCPUs${config.hostCpus ? ` · host has ${config.hostCpus}` : ''}`),
                number('vCPUs', 'count', domain.vcpus), number('Maximum vCPUs', 'maximum', domain.maxVcpus), acts(button('Apply', 'apply', 'pri')))),
            card('Memory', form('memory', (values) => ({ action: 'vm.memory', memory: Number(values.memory), maximum: Number(values.maximum) }),
                note(`Current: ${domain.memory} of ${domain.maxMemory} MiB${config.hostMemory ? ` · host has ${config.hostMemory} MiB` : ''}`),
                number('Memory (MiB)', 'memory', domain.memory, 16), number('Maximum memory (MiB)', 'maximum', domain.maxMemory, 16), acts(button('Apply', 'apply', 'pri')))),
            card('Disks', ...disks.map((disk) => diskForm(disk, config.capacities[disk.target])), addDiskForm()),
            card('CD-ROM', ...(drives.length ? drives.map(mediaForm) : [note('No CD-ROM drive. Add one in Advanced XML.')])),
            card('Network',
                el('datalist', { id: 'vmcfg-networks' }, ...config.networks.map((network) => el('option', { value: network }))),
                ...domain.interfaces.map((nic) => netForm(nic, config.networks)),
                form('net-add', (values) => ({ action: 'vm.net.add', ...values, mac: values.mac || undefined }),
                    el('p', {}, el('b', { text: 'Add interface' })),
                    ...netFields({ type: 'network', source: config.networks[0] ?? '', model: 'virtio' }, config.networks),
                    input('MAC address (optional)', 'mac', { placeholder: '52:54:00:…' }),
                    acts(button('Add interface', 'add', 'pri')))),
            card('Options', form('options', (values) => ({ action: 'vm.autostart', enabled: values.enabled === 'on' }),
                el('label', { class: 'chk vmcfg-wide' }, el('input', { type: 'checkbox', name: 'enabled', checked: config.autostart }), 'Start this VM when the host boots'),
                acts(button('Save', 'save', 'pri')))),
            card('Advanced XML', form('xml', (values) => ({ action: 'vm.define', xml: values.xml, hash }),
                note('Changes apply after the VM is fully shut down and started. Name and UUID must stay unchanged. The XML can contain console passwords.'),
                xml, acts(button('Save XML', 'save', 'pri'), discard))),
        );
    };

    load();
};
