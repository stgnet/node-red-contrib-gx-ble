'use strict';
// Thin BlueZ D-Bus client, shaped by one hard constraint: it must run
// as an unprivileged user (e.g. `nodered` on Venus OS), and only pure JS
// installs there (no compiler on the device). BlueZ's D-Bus policy on Venus
// admits any local user (verified empirically on v3.75) — that fact is what
// lets this package exist without an exec node or raw HCI access.

const dbus = require('dbus-next');
const { Variant } = dbus;

const BLUEZ = 'org.bluez';
const OM_IFACE = 'org.freedesktop.DBus.ObjectManager';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';
const ADAPTER_IFACE = 'org.bluez.Adapter1';
const DEVICE_IFACE = 'org.bluez.Device1';
const CHAR_IFACE = 'org.bluez.GattCharacteristic1';

let bus = null;
function getBus() {
    if (!bus) bus = dbus.systemBus();
    return bus;
}

function withTimeout(promise, ms, what) {
    let t;
    const timer = new Promise((_, reject) => {
        t = setTimeout(() => reject(new Error(`timeout (${ms} ms) during ${what}`)), ms);
    });
    return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}

// dbus-next wraps values in Variant, recursively; flatten to plain JS.
function plain(v) {
    if (v instanceof Variant) return plain(v.value);
    if (Buffer.isBuffer(v)) return v;
    if (Array.isArray(v)) return v.map(plain);
    if (v && typeof v === 'object') {
        const o = {};
        for (const [k, val] of Object.entries(v)) o[k] = plain(val);
        return o;
    }
    return v;
}

async function managedObjects() {
    const root = await getBus().getProxyObject(BLUEZ, '/');
    return root.getInterface(OM_IFACE).GetManagedObjects();
}

let cachedAdapterPath = null;
async function adapterPath() {
    if (cachedAdapterPath) return cachedAdapterPath;
    const objs = await managedObjects();
    for (const [path, ifaces] of Object.entries(objs)) {
        if (ifaces[ADAPTER_IFACE]) {
            cachedAdapterPath = path;
            return path;
        }
    }
    throw new Error('no Bluetooth adapter found — is the USB dongle attached?');
}

// Flatten already-plain()ed Device1 properties into our device record shape.
function deviceRecord(p) {
    const manufacturerData = {};
    for (const [id, buf] of Object.entries(p.ManufacturerData || {})) {
        manufacturerData[Number(id)] = Buffer.isBuffer(buf) ? buf.toString('hex') : String(buf);
    }
    return {
        mac: p.Address,
        name: p.Name || p.Alias || null,
        rssi: typeof p.RSSI === 'number' ? p.RSSI : null,
        addressType: p.AddressType || null,
        uuids: (p.UUIDs || []).map((u) => u.toLowerCase()),
        manufacturerData,
        connected: !!p.Connected,
        paired: !!p.Paired,
    };
}

// Every Device1 object BlueZ currently knows. Devices with a null rssi are
// stale cache entries, not currently in radio range.
async function listDevices() {
    const objs = await managedObjects();
    const out = [];
    for (const [path, ifaces] of Object.entries(objs)) {
        if (ifaces[DEVICE_IFACE]) out.push(deviceRecord(plain(ifaces[DEVICE_IFACE])));
    }
    return out;
}

// Refcounted discovery so overlapping scans (array + stream, or several
// nodes) share one radio sweep instead of fighting over StartDiscovery.
let discoveryRefs = 0;
let weStartedDiscovery = false;
async function getAdapter() {
    const aPath = await adapterPath();
    const proxy = await getBus().getProxyObject(BLUEZ, aPath);
    return proxy.getInterface(ADAPTER_IFACE);
}
async function acquireDiscovery() {
    if (++discoveryRefs > 1) return;
    const adapter = await getAdapter();
    try {
        await adapter.SetDiscoveryFilter({ Transport: new Variant('s', 'le') });
    } catch (e) { /* older BlueZ or filter already set — not fatal */ }
    try {
        await adapter.StartDiscovery();
        weStartedDiscovery = true;
    } catch (e) {
        // Something else (e.g. Venus's own sensor scanner) is already
        // discovering; ride along on its sweep — but then it's not ours
        // to stop later.
        if (!/InProgress/i.test(String(e))) {
            discoveryRefs--;
            throw e;
        }
        weStartedDiscovery = false;
    }
}
async function releaseDiscovery() {
    if (--discoveryRefs > 0) return;
    if (weStartedDiscovery) {
        weStartedDiscovery = false;
        try { await (await getAdapter()).StopDiscovery(); } catch (e) { /* adapter gone mid-scan */ }
    }
}

async function discover(durationMs = 8000) {
    await acquireDiscovery();
    try {
        await new Promise((r) => setTimeout(r, durationMs));
        // Snapshot BEFORE stopping: BlueZ drops the RSSI property from
        // Device1 objects as soon as discovery ends, and RSSI is how
        // callers tell live devices from stale cache entries.
        return await listDevices();
    } finally {
        await releaseDiscovery();
    }
}

// Streaming discovery: onDevice(record) fires the moment a device is
// actually sighted — either BlueZ creates its Device1 object
// (InterfacesAdded) or refreshes the RSSI of one it already knew
// (PropertiesChanged). Each device is reported at most once per call.
// Returns the number of devices reported.
async function discoverStream(durationMs, onDevice) {
    const bus = getBus();
    const dbusCtl = (await bus.getProxyObject('org.freedesktop.DBus', '/org/freedesktop/DBus'))
        .getInterface('org.freedesktop.DBus');
    const MATCH_ADDED = "type='signal',sender='org.bluez',interface='org.freedesktop.DBus.ObjectManager',member='InterfacesAdded'";
    const MATCH_PROPS = "type='signal',sender='org.bluez',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',arg0='org.bluez.Device1'";

    // Seed with what BlueZ already has, so a PropertiesChanged on a cached
    // device can be fleshed out to a full record. Cached devices are NOT
    // emitted up front — only an actual sighting counts.
    const known = new Map();
    for (const [path, ifaces] of Object.entries(await managedObjects())) {
        if (ifaces[DEVICE_IFACE]) known.set(path, deviceRecord(plain(ifaces[DEVICE_IFACE])));
    }
    const emitted = new Set();
    const maybeEmit = (path) => {
        if (emitted.has(path)) return;
        emitted.add(path);
        try { onDevice({ ...known.get(path) }); } catch (e) { /* consumer's problem */ }
    };

    const handler = (msg) => {
        try {
            if (msg.interface === OM_IFACE && msg.member === 'InterfacesAdded') {
                const dev = msg.body[1][DEVICE_IFACE];
                if (!dev) return;
                known.set(msg.body[0], deviceRecord(plain(dev)));
                maybeEmit(msg.body[0]);
            } else if (msg.interface === PROPS_IFACE && msg.member === 'PropertiesChanged'
                       && msg.body[0] === DEVICE_IFACE && known.has(msg.path)) {
                const ch = plain(msg.body[1]);
                const rec = known.get(msg.path);
                if (typeof ch.RSSI === 'number') rec.rssi = ch.RSSI;
                if (ch.Name) rec.name = ch.Name;
                if (ch.UUIDs) rec.uuids = ch.UUIDs.map((u) => u.toLowerCase());
                if ('RSSI' in ch) maybeEmit(msg.path);
            }
        } catch (e) { /* never let a malformed signal kill the bus listener */ }
    };

    bus.on('message', handler);
    await dbusCtl.AddMatch(MATCH_ADDED);
    await dbusCtl.AddMatch(MATCH_PROPS);
    try {
        await acquireDiscovery();
        try {
            await new Promise((r) => setTimeout(r, durationMs));
        } finally {
            await releaseDiscovery();
        }
    } finally {
        bus.removeListener('message', handler);
        try {
            await dbusCtl.RemoveMatch(MATCH_ADDED);
            await dbusCtl.RemoveMatch(MATCH_PROPS);
        } catch (e) { /* bus going down */ }
    }
    return emitted.size;
}

function devicePathFor(aPath, mac) {
    return `${aPath}/dev_${mac.toUpperCase().replace(/:/g, '_')}`;
}

class GattConnection {
    constructor(mac) {
        this.mac = mac;
        this.cleanups = [];
    }

    async connect({ timeoutMs = 15000 } = {}) {
        const aPath = await adapterPath();
        this.path = devicePathFor(aPath, this.mac);
        let proxy;
        try {
            proxy = await getBus().getProxyObject(BLUEZ, this.path);
            proxy.getInterface(DEVICE_IFACE);
        } catch (e) {
            throw new Error(`${this.mac} is not known to BlueZ — run a scan first`);
        }
        this.device = proxy.getInterface(DEVICE_IFACE);
        this.props = proxy.getInterface(PROPS_IFACE);
        await withTimeout(this.device.Connect(), timeoutMs, `connect to ${this.mac}`);
        await this.waitServicesResolved(timeoutMs);

        // Map characteristic UUID -> object path for everything on this device.
        const objs = await managedObjects();
        this.chars = {};
        for (const [p, ifaces] of Object.entries(objs)) {
            const c = ifaces[CHAR_IFACE];
            if (c && p.startsWith(this.path + '/')) {
                this.chars[plain(c.UUID).toLowerCase()] = p;
            }
        }
        return this;
    }

    async waitServicesResolved(timeoutMs) {
        const resolved = plain(await this.props.Get(DEVICE_IFACE, 'ServicesResolved'));
        if (resolved) return;
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error(`timeout waiting for GATT discovery on ${this.mac}`));
            }, timeoutMs);
            const handler = (iface, changed) => {
                if (iface === DEVICE_IFACE && changed.ServicesResolved && plain(changed.ServicesResolved)) {
                    cleanup();
                    resolve();
                }
            };
            const cleanup = () => {
                clearTimeout(timer);
                this.props.removeListener('PropertiesChanged', handler);
            };
            this.props.on('PropertiesChanged', handler);
        });
    }

    async characteristic(uuid) {
        const p = this.chars[uuid.toLowerCase()];
        if (!p) throw new Error(`characteristic ${uuid} not found on ${this.mac}`);
        const proxy = await getBus().getProxyObject(BLUEZ, p);
        return {
            iface: proxy.getInterface(CHAR_IFACE),
            props: proxy.getInterface(PROPS_IFACE),
        };
    }

    async startNotify(uuid, onData) {
        const { iface, props } = await this.characteristic(uuid);
        const handler = (i, changed) => {
            if (i === CHAR_IFACE && changed.Value) onData(Buffer.from(plain(changed.Value)));
        };
        props.on('PropertiesChanged', handler);
        await iface.StartNotify();
        this.cleanups.push(async () => {
            props.removeListener('PropertiesChanged', handler);
            try { await iface.StopNotify(); } catch (e) { /* device already gone */ }
        });
    }

    // mode: 'command' = write-without-response (JBD wants this), 'request' = with response
    async write(uuid, bytes, mode = 'command') {
        const { iface } = await this.characteristic(uuid);
        await iface.WriteValue(Array.from(bytes), { type: new Variant('s', mode) });
    }

    async disconnect() {
        for (const fn of this.cleanups.splice(0)) {
            try { await fn(); } catch (e) { /* best effort */ }
        }
        if (this.device) {
            try { await this.device.Disconnect(); } catch (e) { /* already dropped */ }
        }
    }
}

module.exports = { listDevices, discover, discoverStream, GattConnection, adapterPath };
