'use strict';
// JBD/Xiaoxiang BMS driver (Epoch and many rebadged LFP packs).
// Protocol knowledge ported from the sid project (jbd_parse_basic,
// jbd_notify_callback and its Epoch unlock sequence):
//
//   service FF00, write char FF02, notify char FF01
//   request:  DD A5 <cmd> 00 <ck_hi> <ck_lo> 77       (0x03 basic, 0x04 cells)
//   response: DD <cmd> <status> <len> <payload> <ck_hi> <ck_lo> 77
//   checksum: 16-bit two's complement of sum over status+len+payload
//   Epoch PIN unlock (only if the pack has a non-default PIN):
//     -> FF AA 15 06 <6 ASCII digits> <ck>,  ck = (0x15+0x06+sum(digits)) & 0xFF
//     <- FF AA 16 01 <status> <ck>,          status 0x00 = accepted
//
// Responses span multiple 20-byte notifications and must be reassembled.

const { GattConnection } = require('./bluez');

const NOTIFY_UUID = '0000ff01-0000-1000-8000-00805f9b34fb';
const WRITE_UUID = '0000ff02-0000-1000-8000-00805f9b34fb';

const CMD_BASIC = [0xdd, 0xa5, 0x03, 0x00, 0xff, 0xfd, 0x77];
const CMD_CELLS = [0xdd, 0xa5, 0x04, 0x00, 0xff, 0xfc, 0x77];

// Incremental reassembler, a direct port of sid's notify-callback state
// machine: bytes accumulate until a complete DD..77 (telemetry) or FF AA
// (unlock ack) frame is present, then the frame is emitted and the buffer
// reset. Waiters are promise-based instead of sid's volatile flags.
class FrameCollector {
    constructor() {
        this.buf = [];
        this.waiters = []; // {match(frame), resolve, reject, timer}
    }

    push(data) {
        for (const b of data) {
            if (this.buf.length === 0 && b !== 0xdd && b !== 0xff) continue;
            this.buf.push(b);
            if (this.buf[0] === 0xdd) {
                if (b === 0x77 && this.buf.length > 4) this.tryEmitTelemetry();
            } else if (this.buf[0] === 0xff && this.buf.length >= 4) {
                const total = 4 + this.buf[3] + 1;
                if (this.buf.length >= total) {
                    this.emit({ kind: 'ack', frame: this.buf.slice(0, total) });
                    this.buf = [];
                }
            }
            if (this.buf.length > 512) this.buf = [];
        }
    }

    tryEmitTelemetry() {
        const f = this.buf;
        const len = f[3];
        const total = 4 + len + 3;
        if (f.length < total) return; // a payload byte happened to be 0x77
        let sum = 0;
        for (let i = 2; i < 4 + len; i++) sum += f[i];
        const ck = (f[4 + len] << 8) | f[4 + len + 1];
        const ok = ((sum + ck) & 0xffff) === 0 && f[total - 1] === 0x77 && f[2] === 0x00;
        if (ok) this.emit({ kind: 'telemetry', cmd: f[1], frame: f.slice(0, total) });
        this.buf = [];
    }

    emit(evt) {
        for (let i = 0; i < this.waiters.length; i++) {
            if (this.waiters[i].match(evt)) {
                const [w] = this.waiters.splice(i, 1);
                clearTimeout(w.timer);
                w.resolve(evt);
                return;
            }
        }
    }

    wait(match, timeoutMs, what) {
        return new Promise((resolve, reject) => {
            const w = { match, resolve, reject };
            w.timer = setTimeout(() => {
                this.waiters = this.waiters.filter((x) => x !== w);
                reject(new Error(`no response from BMS (${what})`));
            }, timeoutMs);
            this.waiters.push(w);
        });
    }

    dispose() {
        for (const w of this.waiters.splice(0)) {
            clearTimeout(w.timer);
            w.reject(new Error('connection closed'));
        }
    }
}

const u16 = (p, o) => (p[o] << 8) | p[o + 1];
const s16 = (p, o) => {
    const v = u16(p, o);
    return v & 0x8000 ? v - 0x10000 : v;
};

// Field offsets/scaling from sid + the standard JBD layout.
function parseBasic(frame) {
    const p = frame.slice(4);
    const out = {
        voltage: u16(p, 0) / 100, // 10 mV units
        current: s16(p, 2) / 100, // 10 mA units, + charging / - discharging
        remainAh: u16(p, 4) / 100,
        fullAh: u16(p, 6) / 100,
        cycles: u16(p, 8),
        protectionBits: u16(p, 16),
        soc: p[19],
        fetCharge: !!(p[20] & 1),
        fetDischarge: !!(p[20] & 2),
        cellCount: p[21],
        tempsC: [],
    };
    for (let t = 0; t < p[22]; t++) out.tempsC.push((u16(p, 23 + 2 * t) - 2731) / 10);
    out.watts = Math.round(out.voltage * out.current * 10) / 10;
    return out;
}

function parseCells(frame) {
    const p = frame.slice(4);
    const cellsMv = [];
    for (let c = 0; c + 1 < frame[3]; c += 2) cellsMv.push(u16(p, c));
    return cellsMv;
}

function unlockFrame(pin) {
    const digits = String(pin).replace(/\D/g, '').padStart(6, '0').slice(-6);
    const frame = [0xff, 0xaa, 0x15, 0x06];
    let sum = 0x15 + 0x06;
    for (const ch of digits) {
        frame.push(ch.charCodeAt(0));
        sum += ch.charCodeAt(0);
    }
    frame.push(sum & 0xff);
    return frame;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// JBD BMSes go mute for a moment after a disconnect — an immediate
// reconnect gets a link but no answers. Enforce a small per-device gap.
const lastDisconnect = new Map();
const RECONNECT_GAP_MS = 1500;

async function readStatusOnce(mac, { pin, connectTimeoutMs = 15000, responseTimeoutMs = 5000 } = {}) {
    const last = lastDisconnect.get(mac) || 0;
    const wait = last + RECONNECT_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);

    const conn = new GattConnection(mac);
    await conn.connect({ timeoutMs: connectTimeoutMs });
    const frames = new FrameCollector();
    try {
        await conn.startNotify(NOTIFY_UUID, (buf) => frames.push(buf));
        // Give the CCCD enable a moment to actually take effect on the BMS
        // side before the first request, or its reply can be lost.
        await sleep(300);

        if (pin && pin !== '000000') {
            const ackWait = frames.wait(
                (e) => e.kind === 'ack' && e.frame[1] === 0xaa && e.frame[2] === 0x16,
                2000, 'PIN unlock ack'
            );
            await conn.write(WRITE_UUID, unlockFrame(pin));
            try {
                const ack = await ackWait;
                if (ack.frame[4] !== 0x00) throw new Error('BMS rejected the PIN');
            } catch (e) {
                if (/rejected/.test(String(e))) throw e;
                // No ack at all: sid continues anyway — older firmware
                // doesn't implement the unlock exchange.
            }
        }

        // Request basic status; on silence, resend once on the same
        // connection — a lost write-without-response is not unheard of.
        let basic;
        for (let attempt = 1; ; attempt++) {
            const basicWait = frames.wait((e) => e.kind === 'telemetry' && e.cmd === 0x03,
                responseTimeoutMs, 'basic status');
            await conn.write(WRITE_UUID, CMD_BASIC);
            try {
                basic = await basicWait;
                break;
            } catch (e) {
                if (attempt >= 2) throw e;
            }
        }

        const result = { mac, ts: Date.now(), type: 'jbd', ...parseBasic(basic.frame) };

        const cellsWait = frames.wait((e) => e.kind === 'telemetry' && e.cmd === 0x04,
            responseTimeoutMs, 'cell voltages');
        await conn.write(WRITE_UUID, CMD_CELLS);
        try {
            result.cellsMv = parseCells((await cellsWait).frame);
        } catch (e) {
            // Basic status alone is still a useful answer.
        }
        return result;
    } finally {
        frames.dispose();
        await conn.disconnect();
        lastDisconnect.set(mac, Date.now());
    }
}

// One transparent retry on a fresh connection: covers the BMS variants that
// accept a connect but stay mute until they've been dropped once.
async function readStatus(mac, opts = {}) {
    try {
        return await readStatusOnce(mac, opts);
    } catch (e) {
        if (!/no response from BMS/.test(String(e))) throw e;
        await sleep(500); // on top of the per-device reconnect gap
        return readStatusOnce(mac, opts);
    }
}

module.exports = { readStatus };
