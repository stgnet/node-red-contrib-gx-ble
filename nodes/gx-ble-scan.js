'use strict';
module.exports = function (RED) {
    const bluez = require('../lib/bluez');
    const { classify } = require('../lib/classify');

    function GxBleScanNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        let busy = false;

        node.on('input', async (msg, send, done) => {
            if (busy) {
                node.status({ fill: 'yellow', shape: 'ring', text: 'scan already running' });
                done();
                return;
            }
            busy = true;
            const secs = Number(msg.duration) || Number(config.duration) || 30;
            const mode = config.output || 'stream';
            node.status({ fill: 'blue', shape: 'dot', text: `scanning ${secs}s` });
            try {
                if (mode === 'stream') {
                    // Emit each device the moment BlueZ sights it. Order is
                    // radio order — meaningless by design.
                    let count = 0;
                    await bluez.discoverStream(secs * 1000, (d) => {
                        count++;
                        node.status({ fill: 'blue', shape: 'dot', text: `scanning: ${count} found` });
                        send({
                            ...msg,
                            payload: { ...d, type: classify(d) },
                            topic: `gx-ble/scan/${d.mac}`,
                        });
                    });
                    node.status({ fill: 'green', shape: 'dot', text: `${count} devices` });
                } else {
                    let devices = await bluez.discover(secs * 1000);
                    if (config.activeOnly !== false) {
                        // null RSSI = stale BlueZ cache entry, not currently in range
                        devices = devices.filter((d) => d.rssi !== null || d.connected);
                    }
                    devices = devices.map((d) => ({ ...d, type: classify(d) }));
                    devices.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
                    node.status({ fill: 'green', shape: 'dot', text: `${devices.length} devices` });
                    msg.payload = devices;
                    send(msg);
                }
                done();
            } catch (err) {
                node.status({ fill: 'red', shape: 'ring', text: err.message || String(err) });
                done(err);
            } finally {
                busy = false;
            }
        });

        node.on('close', () => node.status({}));
    }

    RED.nodes.registerType('gx-ble-scan', GxBleScanNode);
};
