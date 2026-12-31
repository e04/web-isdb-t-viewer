import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { syntheticIQ, testPacket } from './synthetic-iq.js';
import { TransportJoiner } from '../src/transport/joiner.js';
import { WindowAssembler, WINDOW_BLOCKS } from '../src/receiver/capture/windows.js';

test('streaming transfers only new samples, retaining no overlap in the capture queue', () => {
  const assembler = new WindowAssembler(2048000, 0);
  const block = new Uint8Array(65536),
    positions = [];
  for (let i = 0; i < WINDOW_BLOCKS * 2; i++) {
    block.fill(i);
    const capture = assembler.push(block.buffer);
    if (capture) {
      positions.push(capture.firstSample);
      assert.equal(capture.bytes.length, WINDOW_BLOCKS * 65536);
      assert.equal(capture.bytes[0], i - (WINDOW_BLOCKS - 1));
      assert.equal(capture.bytes.at(-1), i & 255);
      structuredClone(capture.bytes, { transfer: [capture.bytes.buffer] });
    }
  }
  assert.deepEqual(positions, [0, WINDOW_BLOCKS * 32768]);
});

test('real Worker stitches consecutive QPSK chunks and reacquires after a missing chunk', async (t) => {
  const worker = new Worker(new URL('./worker-entry.js', import.meta.url));
  t.after(() => worker.terminate());
  const samples = 64 * 32768;
  const iq = syntheticIQ(samples * 4);
  const joiner = new TransportJoiner();
  let last;
  for (const index of [0, 1, 3]) {
    const buffer = iq.slice(2 * index * samples, 2 * (index + 1) * samples).buffer;
    const { result } = await new Promise((resolve, reject) => {
      const handle = (message) => {
        if (message.type === 'progress') return;
        worker.off('message', handle);
        worker.off('error', reject);
        if (message.error) reject(new Error(message.error));
        else resolve(message);
      };
      worker.on('message', handle);
      worker.once('error', reject);
      worker.postMessage(
        {
          buffer,
          sessionId: 1,
          jobId: index,
          firstSample: index * samples,
          options: {
            decode: true,
            live: true,
            sampleRate: 2048000,
            offset: 400000,
          },
        },
        [buffer],
      );
    });
    assert.equal(result.transport.failedPackets, 0);
    assert.ok(result.transport.validPackets > 80);
    const { bytes, overlap, discontinuity } = joiner.push(result.transport.bytes);
    assert.equal(discontinuity, index === 3);
    if (index === 1) assert.ok(overlap > 20);
    if (index === 3) last = undefined;
    const view = new DataView(bytes.buffer);
    for (let at = 0; at < bytes.length; at += 188) {
      const id = view.getUint32(at + 4);
      if (last !== undefined) assert.equal(id, last + 1);
      assert.deepEqual(bytes.subarray(at, at + 188), testPacket(id));
      last = id;
    }
  }
});

test('real Worker streams 256ms QPSK chunks continuously with zero packet loss', async (t) => {
  const worker = new Worker(new URL('./worker-entry.js', import.meta.url));
  t.after(() => worker.terminate());
  const samples = WINDOW_BLOCKS * 32768;
  const iq = syntheticIQ(samples * 6);
  const joiner = new TransportJoiner();
  let last;
  let totalPackets = 0;
  for (let index = 0; index < 6; index++) {
    const buffer = iq.slice(2 * index * samples, 2 * (index + 1) * samples).buffer;
    const { result } = await new Promise((resolve, reject) => {
      const handle = (message) => {
        if (message.type === 'progress') return;
        worker.off('message', handle);
        worker.off('error', reject);
        if (message.error) reject(new Error(message.error));
        else resolve(message);
      };
      worker.on('message', handle);
      worker.once('error', reject);
      worker.postMessage(
        {
          buffer,
          sessionId: 2,
          jobId: index,
          firstSample: index * samples,
          options: {
            decode: true,
            live: true,
            sampleRate: 2048000,
            offset: 400000,
          },
        },
        [buffer],
      );
    });
    if (index >= 2) {
      assert.equal(result.transport.failedPackets, 0);
      assert.ok(result.transport.validPackets > 50);
      const { bytes, discontinuity } = joiner.push(result.transport.bytes);
      assert.equal(discontinuity, false);
      const view = new DataView(bytes.buffer);
      for (let at = 0; at < bytes.length; at += 188) {
        const id = view.getUint32(at + 4);
        if (last !== undefined) assert.equal(id, last + 1);
        assert.deepEqual(bytes.subarray(at, at + 188), testPacket(id));
        last = id;
        totalPackets++;
      }
    }
  }
  assert.ok(totalPackets > 250);
});

test('1/16 guard acquisition emits even the first short window exactly once', async () => {
  const { loadDecoder } = await import('../src/decoder/wasm.js');
  const { runDecoder } = await import('../src/decoder/pipeline.js');
  const decoder = await loadDecoder(),
    joiner = new TransportJoiner(),
    samples = WINDOW_BLOCKS * 32768;
  const iq = syntheticIQ(samples * 5, { guard: 64 });
  let last,
    total = 0;
  for (let i = 0; i < 5; i++) {
    const result = runDecoder(decoder, iq.subarray(i * samples * 2, (i + 1) * samples * 2), {
      decode: true,
      live: true,
      resume: i > 0,
    });
    const { bytes, discontinuity } = joiner.push(result.transport.bytes);
    assert.equal(discontinuity, false);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    for (let j = 0; j < bytes.length; j += 188) {
      const id = view.getUint32(j + 4);
      if (last !== undefined) assert.equal(id, last + 1);
      last = id;
      total++;
    }
  }
  assert.ok(total > 200);
});
