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

test(
  'WorkerClient routes selected packets over MessageChannel and falls back after detach',
  { timeout: 10000 },
  async (t) => {
    const { WorkerClient } = await import('../src/receiver/runtime/worker-client.js');
    const { LiveTransport } = await import('../src/media/live-transport.js');
    const { syntheticIQ, testPacket } = await import('./synthetic-iq.js');
    const { pmtPackets } = await import('./ts-fixtures.js');
    const source = new LiveTransport();
    const worker = new Worker(new URL('./worker-entry.js', import.meta.url));
    worker.on('message', (data) => worker.onmessage?.({ data }));
    const client = new WorkerClient(
      5,
      () => {},
      () => worker,
      () => source,
    );
    const received = Promise.withResolvers();
    const detach = source.subscribe(assert.fail, (port) => {
      t.after(() => port.close());
      port.onmessage = ({ data }) => received.resolve(data);
    });
    t.after(() => client.cancel());
    const n = 524288;
    const iq = syntheticIQ(5 * n, {
      packetForId(id) {
        if (id % 16 === 0) {
          const pmt = pmtPackets()[0];
          pmt[3] = 0x10 | ((id / 16) & 15);
          return pmt;
        }
        const packet = testPacket(id);
        packet[2] = 1;
        return packet;
      },
    });
    const run = (i) =>
      client.analyze(
        { bytes: iq.slice(2 * i * n, 2 * (i + 1) * n), firstSample: i * n },
        { decode: true, live: true, sampleRate: 2048000, offset: 400000 },
      );
    for (let i = 0; i < 4; i++) {
      const result = await run(i);
      assert.equal(result.transport.bytes.length, 0);
      assert.equal(result.delivery.direct, true);
      if (i >= 2) assert.equal(result.delivery.programInformation.serviceId, 42);
    }
    const batch = await received.promise;
    assert.equal(batch.type, 'transport');
    assert.equal(batch.servicePid, 0x1fc8);
    assert.equal(batch.groups[0].map.videoPid, 0x101);
    assert.ok(batch.groups[0].offsets.length);
    const bytes = new Uint8Array(batch.buffer);
    for (const offset of batch.groups.flatMap((g) => g.offsets)) assert.equal(bytes[offset + 2], 1);
    detach();
    const fallback = await run(4);
    assert.equal(fallback.delivery.direct, false);
    assert.ok(fallback.transport.bytes.length);
    assert.ok(fallback.delivery.groups[0].offsets.length);
  },
);
