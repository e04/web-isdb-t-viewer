import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { syntheticIQ, testPacket } from './synthetic-iq.js';
import { TransportJoiner } from '../src/transport/joiner.js';
import { WindowAssembler } from '../src/receiver/capture/windows.js';

test('streaming transfers only new samples, retaining no overlap in the capture queue', () => {
  const assembler = new WindowAssembler(2048000, 0);
  const block = new Uint8Array(65536),
    positions = [];
  for (let i = 0; i < 374; i++) {
    block.fill(i);
    const capture = assembler.push(block.buffer);
    if (capture) {
      positions.push(capture.firstSample);
      assert.equal(capture.bytes.length, 187 * 65536);
      assert.equal(capture.bytes[0], i - 186);
      assert.equal(capture.bytes.at(-1), i & 255);
      structuredClone(capture.bytes, { transfer: [capture.bytes.buffer] });
    }
  }
  assert.deepEqual(positions, [0, 187 * 32768]);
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
