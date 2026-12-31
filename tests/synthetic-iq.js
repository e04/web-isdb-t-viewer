// Deterministic Mode 3 loopback: numbered TS payloads, QPSK 2/3, I=2, GI=1/8.
// This exercises the receiver's coding and modulation conventions, not an RF model.
import { tmccFrame } from './tmcc-fixture.js';
import { loadDecoder } from '../src/decoder/wasm.js';
import { FREQUENCY_PERM } from '../src/decoder/isdb-tables.js';

import { ANALYSIS_RATE, SAMPLE_RATE, TUNER_OFFSET, TAU } from '../src/decoder/constants.js';

// Only the transmitter runs here. Its inverse transform uses the production
// WASM butterfly with conjugated input and output in a separate instance.
const { api } = await loadDecoder();
const base = Number(api.__heap_base);
const re = new Float64Array(api.memory.buffer, base, 1024);
const im = new Float64Array(api.memory.buffer, base + 8192, 1024);

// Systematic RS(204,188) encoder for the test transmitter. Precompute the
// 16 feedback taps for every possible input byte in GF(256).
const taps = [59, 13, 104, 189, 68, 209, 30, 8, 163, 65, 41, 229, 98, 50, 36, 59];
const feedback = Array.from({ length: 256 }, (_, input) =>
  Uint8Array.from(taps, (tap) => {
    let sum = 0;
    for (let v = input; v; v >>= 1) {
      if (v & 1) sum ^= tap;
      tap = (tap << 1) ^ (tap & 128 ? 0x11d : 0);
    }
    return sum;
  }),
);
export function rsEncode(packet) {
  const out = new Uint8Array(204);
  out.set(packet);
  const parity = out.subarray(188);
  for (const value of packet) {
    const row = feedback[value ^ parity[0]];
    for (let i = 0; i < 15; i++) parity[i] = parity[i + 1] ^ row[i];
    parity[15] = row[15];
  }
  return out;
}

export function testPacket(id) {
  const packet = new Uint8Array(188);
  packet.set([0x47, 1, 0, 0x10 | (id & 15)]);
  new DataView(packet.buffer).setUint32(4, id);
  for (let i = 8; i < 188; i++) packet[i] = (id * 17 + i * 73) & 255;
  return packet;
}

function codedBits(symbols, errors, rate, packetForId) {
  const pattern = ['11', '1101', '110110', '1101100110', '11010101100110'][rate];
  const perFrame = [48, 64, 72, 80, 84][rate];
  const count = Math.ceil((symbols * perFrame) / 204) + 12;
  const interleaved = new Uint8Array(count * 204);
  let reg;
  for (let p = 0; p < count; p++) {
    const data = rsEncode(packetForId(p));
    for (let i = 0; i < errors; i++) data[1 + i * 23] ^= 123;
    if (p % perFrame === 0) reg = 0xa9;
    for (let i = 0; i < 204; i++) {
      let mask = 0;
      for (let j = 0; j < 8; j++) {
        const next = ((reg >> 13) ^ (reg >> 14)) & 1;
        reg = ((reg << 1) | next) & 0x7fff;
        mask = mask * 2 + next;
      }
      const dst = 204 * (p + (i % 12)) + i;
      if (dst < interleaved.length) interleaved[dst] = i === 203 ? 0x47 : data[i + 1] ^ mask;
    }
  }
  const parity = Uint8Array.from({ length: 128 }, (_, i) =>
    i.toString(2).split('1').length % 2 === 0 ? 1 : 0,
  );
  const bits = new Uint8Array(symbols * 768);
  let state = 0,
    index = 0,
    phase = 0;
  for (const byte of interleaved) {
    for (let k = 7; k >= 0; k--) {
      state = ((state << 1) | ((byte >> k) & 1)) & 127;
      if (pattern[phase++ % pattern.length] === '1') bits[index++] = parity[state & 0x4f];
      if (pattern[phase++ % pattern.length] === '1') bits[index++] = parity[state & 0x6d];
      if (index >= bits.length) return bits;
    }
  }
  return bits;
}

export function syntheticIQ(
  samples,
  {
    guard = 128,
    rateIndex = 1,
    frames,
    cfo = 123,
    frameErrors = [],
    packetErrors = 0,
    packetForId = testPacket,
  } = {},
) {
  const period = 1024 + guard,
    ratio = SAMPLE_RATE / ANALYSIS_RATE,
    symbols = Math.ceil(samples / ratio / period) + 1;
  const coded = codedBits(symbols + 190, packetErrors, rateIndex, packetForId);
  frames ??= [tmccFrame({ rateIndex }), tmccFrame({ rateIndex }, 0xca11)];
  for (const f of frames) for (const i of frameErrors) f[i] ^= 1;
  const controls = new Set([101, 131, 286, 349, 7, 89, 206, 209, 226, 244, 377, 407]);
  const pilots = new Float64Array(432);
  let reg = 2047;
  for (let k = 0; k < 3024; k++) {
    if (k >= 2592) pilots[k - 2592] = ((1 - 2 * (reg & 1)) * 4) / 3;
    reg = (reg >>> 1) | ((((reg >>> 2) ^ reg) & 1) << 10);
  }
  const iq = new Uint8Array(samples * 2);
  let polarity = 1,
    at = 0;
  const clamp = (x) => Math.min(255, Math.max(0, Math.round(127.5 + x)));
  for (let j = 0; j < symbols; j++) {
    re.fill(0);
    im.fill(0);
    const data = [];
    for (let k = 0; k < 432; k++) {
      const bin = (k - 216 + 1024) % 1024;
      if (k % 12 === 3 * (j % 4)) re[bin] = pilots[k];
      else if (!controls.has(k)) data.push(bin);
    }
    if (frames[Math.floor(j / 204) % frames.length][j % 204]) polarity *= -1;
    for (const k of [101, 131, 286, 349]) re[(k + 808) % 1024] = polarity;
    for (let k = 0; k < 384; k++) {
      const dest = data[FREQUENCY_PERM[k]];
      const t = (j + 2 * (95 - ((5 * k) % 96))) * 384 + k;
      re[dest] = (1 - 2 * coded[2 * t]) * Math.SQRT1_2;
      im[dest] = -(1 - 2 * (coded[2 * (t - 120) + 1] ?? 0)) * Math.SQRT1_2;
    }
    api.transform(re.byteOffset, im.byteOffset, 1024);
    while (at < samples && at / ratio < (j + 1) * period) {
      const pos = at / ratio - j * period,
        i = (Math.floor(pos) + 1024 - guard) % 1024,
        next = (i + 1) % 1024;
      const f = pos - Math.floor(pos);
      const a = re[i] * (1 - f) + re[next] * f,
        b = -im[i] * (1 - f) - im[next] * f;
      const angle = (TAU * (-TUNER_OFFSET + cfo) * at) / SAMPLE_RATE,
        c = Math.cos(angle),
        s = Math.sin(angle);
      iq[2 * at] = clamp(2 * (a * c - b * s));
      iq[2 * at + 1] = clamp(2 * (a * s + b * c));
      at++;
    }
  }
  return iq;
}

// Fixed noise floor with an optional rotating echo delayed by 16 input samples.
export function noisyIQ(iq, amplitude, seed, echo = 0, doppler = 0) {
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const quantize = (x) =>
    Math.min(255, Math.max(0, Math.round(127.5 + amplitude * x + 30 * (random() + random() - 1))));
  const out = new Uint8Array(iq.length);
  for (let k = 0; k < iq.length; k += 2) {
    let i = iq[k] - 127.5,
      q = iq[k + 1] - 127.5;
    if (echo && k >= 32) {
      const phase = (TAU * doppler * (k / 2)) / SAMPLE_RATE;
      const c = echo * Math.cos(phase),
        s = echo * Math.sin(phase);
      const x = iq[k - 32] - 127.5,
        y = iq[k - 31] - 127.5;
      i += c * x - s * y;
      q += s * x + c * y;
    }
    out[k] = quantize(i);
    out[k + 1] = quantize(q);
  }
  return out;
}
