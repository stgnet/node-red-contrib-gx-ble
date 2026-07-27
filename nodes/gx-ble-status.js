'use strict';
module.exports = function (RED) {
    const bluez = require('../lib/bluez');
    const jbd = require('../lib/jbd');
    const { classify, TYPES } = require('../lib/classify');

    // BLE is a shared radio and packs accept one connection at a time, so all
    // gx-ble-status nodes in the runtime share one work queue.
    let queue = Promise.resolve();
    function enqueue(work) {
        const run = queue.then(work, work);
        queue = run.catch(() => {});
        return run;
    }

    // BlueZ purges unconnected devices ~30s after discovery stops, so a MAC
    // that a scan saw a minute ago may already be gone from the cache. Run a
    // short discovery of our own before concluding a device is absent.
    async function findDevice(mac) {
        const match = (d) => d.mac.toLowerCase() === mac.toLowerCase();
        let known = (await bluez.listDevices()).find(match);
        if (!known) known = (await bluez.discover(6000)).find(match);
        return known || null;
    }

    function GxBleStatusNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.on('input', (msg, send, done) => {
            const p = msg.payload;
            const mac =
                (typeof p === 'string' && p.includes(':') && p) ||
                (p && typeof p === 'object' && (p.mac || p.address)) ||
                config.mac;
            if (!mac) {
                done(new Error('no device MAC: set one on the node or pass it in msg.payload'));
                return;
            }
            const hinted = (p && typeof p === 'object' && p.type) || config.devtype || "auto";
            const pin = msg.pin || config.pin || undefined;

            enqueue(async () => {
                node.status({ fill: 'blue', shape: 'dot', text: `reading ${mac}` });
                const known = await findDevice(mac);
                const type = hinted && hinted !== 'auto'
                    ? hinted
                    : known ? classify(known) : TYPES.UNKNOWN;
                switch (type) {
                    case TYPES.JBD: {
                        if (!known) throw new Error(`${mac} not found — is it in range?`);
                        const status = await jbd.readStatus(mac, { pin });
                        node.status({
                            fill: 'green', shape: 'dot',
                            text: `${status.soc}% ${status.voltage}V ${status.current}A`,
                        });
                        return status;
                    }
                    default: {
                        // Recognized-but-unported (victron/ruuvi/mopeka/sok) or
                        // unknown: return identity + raw advertisement so a
                        // downstream flow can still act on it.
                        node.status({ fill: 'yellow', shape: 'ring', text: `${type}: no driver yet` });
                        return {
                            mac, ts: Date.now(), type,
                            supported: false,
                            reason: known
                                ? `no status driver for type "${type}" yet`
                                : `${mac} not found in range`,
                            advertisement: known,
                        };
                    }
                }
            }).then(
                (payload) => {
                    msg.payload = payload;
                    msg.topic = msg.topic || `gx-ble/status/${mac}`;
                    send(msg);
                    done();
                },
                (err) => {
                    node.status({ fill: 'red', shape: 'ring', text: err.message || String(err) });
                    done(err);
                }
            );
        });

        node.on('close', () => node.status({}));
    }

    RED.nodes.registerType('gx-ble-status', GxBleStatusNode);
};
