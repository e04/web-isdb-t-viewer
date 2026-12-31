import { loadDecoder } from '../src/decoder/wasm.js';
import { runDecoder } from '../src/decoder/pipeline.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { channels } from '../src/receiver/channels.js';
import { syntheticIQ } from './synthetic-iq.js';
import { ANALYSIS_RATE } from '../src/decoder/constants.js';
const decoder = await loadDecoder();
const analyzeIQ = (bytes, options = {}) => runDecoder(decoder, bytes, options);

test('noise and DC cannot acquire a false QPSK lock', () => {
  let seed = 42;
  const noise = Uint8Array.from({ length: 2048000 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  });
  const { metrics } = analyzeIQ(noise, { live: true });
  assert.ok(metrics.cpCorrelation < 0.3);
  assert.ok(metrics.pilotCoherence < 0.5);
  assert.equal(metrics.locked, false);
  const dc = analyzeIQ(new Uint8Array(2048000).fill(128));
  assert.equal(dc.metrics.locked, false);
  assert.equal(dc.metrics.clearQpsk, false);
  assert.equal(dc.metrics.evmPercent, null);
});
const fixture = 'experiments/one-seg/results/ch27-g28.cu8';
test('real capture agrees with Python reference', { skip: !existsSync(fixture) }, async () => {
  const m = runDecoder(await loadDecoder(), readFileSync(fixture), {}).metrics;
  assert.equal(m.guard, 128);
  assert.equal(m.integerCfoBins, 1);
  assert.ok(Math.abs(m.cpCorrelation - 0.971948) < 0.002);
  assert.ok(Math.abs(m.evmPercent - 20.14365) < 0.1);
  assert.ok(Math.abs(m.merDb - 13.917235) < 0.1);
});
test('UHF channel frequencies and malformed IQ', () => {
  assert.equal(channels.length, 40);
  assert.equal(new Set(channels.map((c) => c.channel)).size, 40);
  assert.ok(Math.abs(channels.find((c) => c.channel === 27).center - 557142857.142857) < 0.001);
  assert.ok(Math.abs(channels.find((c) => c.channel === 16).center - 491142857.142857) < 0.001);
  assert.throws(() => analyzeIQ(new Uint8Array(100)));
  assert.throws(() => analyzeIQ(new Uint8Array(2048001)));
});

test('acquisition follows drift and rejects a stale guard and carrier prediction', () => {
  const cfo = (7 * ANALYSIS_RATE) / 1024 + 123;
  const iq = syntheticIQ(2600000, { cfo });
  const stale = {
    guard: 32,
    timing: 12,
    clockPpm: 0,
    totalCfoHz: 0,
    elapsed: 0,
    integerCfoBins: -19,
    firstSpPhase: 1,
  };
  const options = { live: true, sampleRate: 2048100 };
  const { metrics: m } = analyzeIQ(iq, { ...options, hint: stale });
  assert.equal(m.guard, 128);
  assert.equal(m.integerCfoBins, 7);
  assert.ok(Math.abs(m.clockPpm + 49) < 6);
  assert.ok(m.clearQpsk);
  const warm = analyzeIQ(iq, { ...options, hint: { ...m, elapsed: 0 } }).metrics;
  assert.deepEqual(Object.keys(warm.guardCandidates), ['128']);
  assert.ok(Math.abs(m.timing - warm.timing) < 4);
});
