import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDecoder } from '../src/decoder/wasm.js';
import { runDecoder } from '../src/decoder/pipeline.js';
import { syntheticIQ, noisyIQ, testPacket, rsEncode } from './synthetic-iq.js';

test('the production loader rejects missing SIMD support', async (t) => {
  t.mock.method(WebAssembly, 'instantiate', async () => {
    throw new WebAssembly.CompileError('SIMD disabled');
  });
  await assert.rejects(loadDecoder(), /WASM SIMD decoder initialization failed: SIMD disabled/);
});

test('native RS repairs up to eight bytes and rejects excess damage', async () => {
  const { api } = await loadDecoder();
  const ptr = Number(api.__heap_base);
  const block = new Uint8Array(api.memory.buffer, ptr, 204);
  const encoded = rsEncode(testPacket(99));
  for (const count of [0, 1, 2, 3, 4, 5, 6, 7, 8, 20]) {
    block.set(encoded);
    for (let i = 0; i < count; i++) block[(i * 23) % 204] ^= i + 1;
    assert.equal(api.correct(ptr), count > 8 ? -1 : count);
    if (count <= 8) assert.deepEqual(block, encoded);
  }
});

test('native IQ to TS recovers numbered packets across guard intervals, short tiles and arena growth', async () => {
  const decoder = await loadDecoder();
  for (const [guard, symbols, first, count] of [
    [32, 495, 122, 82],
    [128, 496, 117, 83],
    [256, 498, 111, 84],
    [64, 496, 120, 83],
  ]) {
    const iq = syntheticIQ(1433601 + guard * 1024, {
      guard,
      frameErrors: [30, 71],
      packetErrors: 2,
    });
    const options = { decode: true, live: true };
    const actual = runDecoder(decoder, iq, options);
    assert.equal(actual.metrics.guard, guard);
    assert.equal(actual.metrics.symbols, symbols);
    assert.ok(Math.abs(actual.metrics.fractionalCfoHz - 123) < 0.2);
    assert.ok(actual.metrics.pilotCoherence > 0.99);
    assert.ok(actual.metrics.evmPercent < 1);
    assert.equal(actual.transport.validPackets, count);
    assert.equal(actual.transport.failedPackets, 0);
    for (let i = 0; i < count; i++)
      assert.deepEqual(
        actual.transport.bytes.subarray(188 * i, 188 * (i + 1)),
        testPacket(first + i),
      );
    assert.ok(actual.transport.tmccCorrected > 0);
    assert.ok(actual.transport.validPackets > 0);
    assert.equal(actual.transport.correctedBytes, actual.transport.validPackets * 2);
  }
});

test('native monitor handles non-nominal rates, offline acquisition and repeated buffers', async () => {
  const decoder = await loadDecoder();
  const iq = syntheticIQ(1048611);
  for (const sampleRate of [2047900, 2048100]) {
    const options = { sampleRate, offset: 399873, live: sampleRate > 2048000 };
    const actual = runDecoder(decoder, iq, options);
    assert.equal(actual.metrics.guard, 128);
    assert.equal(actual.metrics.symbols, 274);
    assert.equal(actual.metrics.clearQpsk, true);
    assert.equal(actual.transport, undefined);
    assert.equal(actual.correlation.length, 1152);
    for (const key of ['raw', 'points', 'correlation']) {
      assert.ok(actual[key].length > 0);
      assert.ok(actual[key].every(Number.isFinite));
    }
    const repeated = runDecoder(decoder, iq, options);
    for (const key of ['raw', 'points', 'correlation'])
      assert.deepEqual(repeated[key], actual[key]);
  }
});

test('adaptive pilots average stationary noise but follow a rotating echo', async () => {
  const decoder = await loadDecoder();
  const iq = syntheticIQ(2048000);
  const decode = (bytes) => runDecoder(decoder, bytes, { decode: true, live: true }).transport;
  // Fixed ±8 smoothing recovers 113 of 148 packets for this noise seed.
  const weak = decode(noisyIQ(iq, 0.31, 42));
  assert.ok(weak.validPackets >= 130);
  // Fixed ±24 smoothing blurs this 30 Hz echo and loses 12 packets.
  const changing = decode(noisyIQ(iq, 0.37, 44, 0.45, 30));
  assert.equal(changing.validPackets, 148);
  assert.equal(changing.failedPackets, 0);
});
