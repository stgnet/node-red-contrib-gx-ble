'use strict';
// Advertisement -> device type. IDs and UUIDs established in the sid project
// (an ESP32 BLE monitor this package's protocol knowledge was ported from):
//   Victron  manufacturer ID 0x02E1 (AES-CTR-encrypted advertisement records)
//   Ruuvi    manufacturer ID 0x0499 (passive-only telemetry)
//   Mopeka   manufacturer ID 0x0059 (passive-only tank sensors)
//   JBD/Epoch advertises its GATT service FF00
//   SOK      advertises FFF0 (observed on SOK-* names; protocol not ported)

const TYPES = {
    JBD: 'jbd',
    VICTRON: 'victron',
    RUUVI: 'ruuvi',
    MOPEKA: 'mopeka',
    SOK: 'sok',
    UNKNOWN: 'unknown',
};

const JBD_ADV_UUID = '0000ff00-0000-1000-8000-00805f9b34fb';
const SOK_ADV_UUID = '0000fff0-0000-1000-8000-00805f9b34fb';

function classify(dev) {
    const mfr = dev.manufacturerData || {};
    if (mfr[0x02e1]) return TYPES.VICTRON;
    if (mfr[0x0499]) return TYPES.RUUVI;
    if (mfr[0x0059]) return TYPES.MOPEKA;
    const uuids = dev.uuids || [];
    if (uuids.includes(JBD_ADV_UUID)) return TYPES.JBD;
    if (uuids.includes(SOK_ADV_UUID)) return TYPES.SOK;
    return TYPES.UNKNOWN;
}

module.exports = { classify, TYPES };
