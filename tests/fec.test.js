import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDecoder } from '../src/decoder/wasm.js';
import { runDecoder } from '../src/decoder/pipeline.js';
import { tmccFrame, setField } from './tmcc-fixture.js';
import { syntheticIQ, testPacket } from './synthetic-iq.js';

const decoder = await loadDecoder();
const decode = (fixture, hint) =>
  runDecoder(decoder, syntheticIQ(2100000, fixture), { decode: true, hint });
const alternating = (options = {}) =>
  [0x35ee, 0xca11].map((sync) => tmccFrame({ rateIndex: 1, ...options }, sync));

for (let rateIndex = 0; rateIndex < 5; rateIndex++) {
  test('native convolutional decoding and packet alignment at rate index ' + rateIndex, () => {
    const { transport: t } = decode({ rateIndex });
    assert.equal(t.parameters.rateIndex, rateIndex);
    assert.ok(t.validPackets > 100);
    assert.equal(t.failedPackets, 0);
    const first = new DataView(t.bytes.buffer).getUint32(4);
    for (let i = 0; i < t.validPackets; i++)
      assert.deepEqual(t.bytes.subarray(188 * i, 188 * (i + 1)), testPacket(first + i));
  });
}

test('undefined TMCC fields and unsupported broadcasts cannot produce transport bytes', () => {
  for (const [fields, error] of [
    [{ systemId: 2 }, /parity-validated/],
    [{ segmentType: 1 }, /parity-validated/],
    [{ systemId: 1 }, /non-television/],
    [{ segmentType: 7 }, /differential/],
  ]) {
    const { transport: t } = decode({ frames: alternating(fields) });
    assert.equal(t.bytes.length, 0);
    assert.match(t.error, error);
    if (!t.tmccFrames) assert.ok(t.tmccInvalidFields > 0);
  }
});

test('TMCC repairs sync and protected bit errors', () => {
  const { transport: t } = decode({ frameErrors: [8, 30, 203] });
  assert.equal(t.parameters.corrected, 2);
  assert.ok(t.validPackets > 0);
});

test('TMCC combining requires alternating polarity and matching boundaries', () => {
  const frames = [...alternating(), ...alternating(), ...alternating()];
  frames.forEach((frame, i) => {
    for (const bit of [32, 50, 74]) frame[bit + i] ^= 1;
  });
  const { transport: t } = decode({ frames });
  assert.ok(t.tmccParityFailures >= 3);
  assert.equal(t.tmccCombined, true);
  assert.ok(t.validPackets > 0);
  setField(frames[2], 1, 16, 0xca11);
  assert.equal(decode({ frames }).transport.tmccFrames, 0);
});

test('cached parameters require alignment and cannot override a fresh TMCC frame', () => {
  const { metrics, transport } = decode({});
  const hint = { ...metrics, elapsed: 0, parameters: transport.parameters };
  const damaged = { frameErrors: [30, 50, 71] };
  const cached = decode(damaged, hint).transport;
  assert.equal(cached.tmccCached, true);
  assert.ok(cached.validPackets > 0);
  for (const patch of [
    { totalCfoHz: 9000 },
    { timing: metrics.timing + 200 },
    { firstSpPhase: (metrics.firstSpPhase + 1) % 4 },
  ]) {
    const t = decode(damaged, { ...hint, ...patch }).transport;
    assert.equal(t.tmccCached, false);
    assert.equal(t.bytes.length, 0);
  }
  const fresh = decode({ frames: alternating({ systemId: 1 }) }, hint).transport;
  assert.equal(fresh.tmccCached, false);
  assert.match(fresh.error, /non-television/);
});

test('soft-folded TMCC recovers when every frame has multiple sync bit errors', () => {
  const frames = [...alternating(), ...alternating(), ...alternating()];
  frames.forEach((frame, i) => {
    // 3 sync-word errors (exceeds 1-bit hard threshold) + 3 protected bit errors
    for (const bit of [2, 6, 12]) frame[bit] ^= 1;
    for (const bit of [32, 50, 74]) frame[bit + i] ^= 1;
  });
  const { transport: t } = decode({ frames });
  assert.equal(t.tmccCombined, true);
  assert.ok(t.validPackets > 0);
});

test('leading burst fade still recovers TS sync and descrambler phase from later packets', () => {
  const iq = syntheticIQ(4200000, { rateIndex: 1 });
  // Wipe out ~0.6s right after the 0.2s frontend skip so the leading 16+ packets are lost.
  const fadeStart = 2 * Math.round(2048000 * 0.22);
  const fadeEnd = 2 * Math.round(2048000 * 0.85);
  for (let i = fadeStart; i < fadeEnd; i++) iq[i] = 128;
  const { transport: t } = runDecoder(decoder, iq, { decode: true, live: true });
  assert.ok(t.validPackets > 80);
});
