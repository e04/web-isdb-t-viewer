import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { runDecoder } from '../src/decoder/pipeline.js';
import { loadDecoder } from '../src/decoder/wasm.js';

for (const decode of [true, false])
  test('direct and transferred IQ agree for ' + (decode ? 'decode' : 'monitor'), async (t) => {
    const bytes = new Uint8Array(2097152).fill(128);
    const options = { decode, live: true };
    const stages = [];
    const expected = runDecoder(await loadDecoder(), bytes, options, (name) => stages.push(name));
    assert.ok(Object.values(expected.timings).every((value) => value >= 0));
    assert.equal('carriers' in expected, false);
    assert.equal('transport' in expected, decode);
    const worker = new Worker(new URL('./worker-entry.js', import.meta.url));
    t.after(() => worker.terminate());
    const progress = [];
    const final = new Promise((resolve, reject) => {
      worker.on('error', reject);
      worker.on('message', (message) => {
        if (message.type === 'progress') progress.push(message.stage);
        else resolve(message);
      });
    });
    worker.postMessage(
      { options, buffer: bytes.buffer, sessionId: 3, jobId: 4, firstSample: 100 },
      [bytes.buffer],
    );
    assert.equal(bytes.byteLength, 0);
    const reply = await final;
    assert.deepEqual(progress, stages);
    assert.equal(reply.type, decode ? 'decoded' : 'monitored');
    assert.deepEqual([reply.sessionId, reply.jobId, reply.firstSample], [3, 4, 100]);
    assert.deepEqual({ ...reply.result, timings: expected.timings }, expected);
  });
