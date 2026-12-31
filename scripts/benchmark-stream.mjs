import { Worker } from 'node:worker_threads';
import { cpus } from 'node:os';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { syntheticIQ, testPacket } from '../tests/synthetic-iq.js';
import { TransportJoiner } from '../src/transport/joiner.js';
import { BLOCK_SAMPLES, WINDOW_BLOCKS } from '../src/receiver/capture/windows.js';

const profileOfdm = process.argv[2] === '--ofdm';
const args = process.argv.slice(profileOfdm ? 3 : 2);
const rounds = Number(args[0] ?? (profileOfdm ? 8 : 6)),
  file = args[1];
if (!Number.isInteger(rounds) || rounds < 1) throw new Error('Pass a positive round count');
const block = BLOCK_SAMPLES,
  stride = WINDOW_BLOCKS * block;
const samples = (rounds + 2) * stride;
console.log({ cpu: cpus()[0].model, node: process.version, rounds, samples });
const iq = file ? new Uint8Array(readFileSync(file)) : syntheticIQ(samples);
if (iq.length < samples * 2) throw new Error('Recording too short: need ' + samples * 2 + ' bytes');
const mode = { name: 'stream SIMD', joiner: new TransportJoiner(), runs: [], ids: [] };

async function run(end, warmup = false) {
  const firstSample = end - stride;
  const options = {
    decode: true,
    live: true,
    sampleRate: 2048000,
    offset: 400000,
  };
  const buffer = iq.slice(2 * firstSample, 2 * end).buffer;
  const start = performance.now();
  const worker = (mode.worker ??= new Worker(new URL('../tests/worker-entry.js', import.meta.url)));
  const { result, startedAt } = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out')), 90000);
    function onMessage(message) {
      if (message.type === 'progress') return;
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('error', reject);
      if (message.error) reject(new Error(message.error));
      else resolve(message);
    }
    worker.once('error', reject);
    worker.on('message', onMessage);
    worker.postMessage({ sessionId: 1, jobId: end, firstSample, options, buffer }, [buffer]);
  });
  const total = performance.now() - start;
  const t = result.transport;
  const joined = t.bytes.length
    ? mode.joiner.push(t.bytes)
    : { bytes: new Uint8Array(), discontinuity: false };
  if (!file && (!warmup || t.validPackets > 0)) {
    assert.equal(t.failedPackets, 0);
    assert.ok(t.validPackets > 0);
    assert.ok(!joined.discontinuity);
    const view = new DataView(joined.bytes.buffer);
    for (let i = 0; i < joined.bytes.length; i += 188) {
      const id = view.getUint32(i + 4);
      if (mode.last !== undefined) assert.equal(id, mode.last + 1);
      assert.deepEqual(joined.bytes.subarray(i, i + 188), testPacket(id));
      mode.last = id;
      if (!warmup) mode.ids.push(id);
    }
  }
  const timings = result.timings;
  const viterbi = Object.entries(timings).reduce(
    (ms, [key, time]) => ms + (key.startsWith('Viterbi') ? time : 0),
    0,
  );
  const row = {
    total,
    dispatch: startedAt - performance.timeOrigin - start,
    frontend: timings['Spectrum and resampling'],
    sync: timings['OFDM synchronization'],
    fft: timings['OFDM FFT'],
    eq: timings['Pilot search and equalization'],
    viterbi,
    packets: joined.bytes.length / 188,
  };
  if (!warmup) mode.runs.push(row);
  console.log(
    JSON.stringify({ mode: mode.name, end, warmup, ...row, discontinuity: joined.discontinuity }),
  );
}
try {
  await run(stride, true);
  await run(2 * stride, true);
  for (let round = 1; round <= rounds; round++) {
    await run((round + 2) * stride);
  }
  const median = (values) => {
    values.sort((a, b) => a - b);
    return (
      (values[Math.floor(values.length / 2)] + values[Math.floor((values.length - 1) / 2)]) / 2
    );
  };
  const row = { mode: mode.name };
  for (const key of Object.keys(mode.runs[0]))
    row[key] = +median(mode.runs.map((r) => r[key])).toFixed(2);
  console.table([row]);
  if (!file) console.log('Verified numbered TS packets:', mode.ids.length);
} finally {
  await mode.worker?.terminate();
}
