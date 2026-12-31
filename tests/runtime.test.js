import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerClient } from '../src/receiver/runtime/worker-client.js';
import { WindowAssembler } from '../src/receiver/capture/windows.js';
import { readBlocks } from '../src/receiver/capture/source.js';

test('USB timeout clears its timer and leaves no unhandled reads', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const blocks = readBlocks(
    {
      readSamples: () => {
        reads++;
        return new Promise(() => {});
      },
    },
    new AbortController().signal,
  );
  const result = blocks.next();
  assert.equal(reads, 4);
  t.mock.timers.tick(5000);
  await assert.rejects(result, /USB read timed out/);
});

test('decoder ignores stale progress, terminates on timeout and rejects cancellation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let terminated = 0;
  const worker = {
    postMessage(message) {
      this.message = message;
    },
    terminate() {
      terminated++;
    },
  };
  const progress = [];
  const client = new WorkerClient(
    2,
    (name) => progress.push(name),
    () => worker,
  );
  const run = () => client.analyze({ bytes: new Uint8Array(4), firstSample: 10 }, { decode: true });
  const result = run();
  const data = { ...worker.message, type: 'progress', stage: 'FFT' };
  worker.onmessage({ data: { ...data, sessionId: 1 } });
  worker.onmessage({ data });
  t.mock.timers.tick(90000);
  await assert.rejects(result, /timed out/);
  worker.onmessage({ data });
  assert.deepEqual(progress, ['FFT']);
  const next = run();
  client.cancel();
  await assert.rejects(next, /Cancelled/);
  t.mock.timers.tick(90000);
  assert.equal(terminated, 2);
  assert.equal(client.jobs.size, 0);
});

test('streaming windows follow the sample clock through transfers', () => {
  const windows = new WindowAssembler(2048000, 500);
  const block = new ArrayBuffer(65536);
  const captures = [];
  for (let i = 0; i < 32; i++) {
    const capture = windows.push(block);
    if (capture) {
      captures.push([capture.firstSample, capture.capturedAt]);
      structuredClone(capture.bytes, { transfer: [capture.bytes.buffer] });
    }
  }
  assert.deepEqual(captures, [
    [0, 500],
    [16 * 32768, 756],
  ]);
});

test('adaptive gain failure disables adjustment cleanly', async () => {
  const { GainAdjuster } = await import('../src/receiver/runtime/gain-adjuster.js');
  const disabled = [];
  let attempts = 0;
  const adjuster = new GainAdjuster(
    { sampleRate: 2048000 },
    { observe: () => 14.4 },
    {
      async setGain() {
        attempts++;
        throw new Error('Gain unavailable');
      },
    },
    {
      disabled: (error) => disabled.push(error.message),
      gain() {},
    },
    new AbortController().signal,
  );
  for (const firstSample of [0, 524288]) await adjuster.observe({}, firstSample, () => firstSample);
  assert.deepEqual(disabled, ['Gain unavailable']);
  assert.equal(attempts, 1);
});

test('in-flight gain adjustment cannot publish after stop', async () => {
  const { GainAdjuster } = await import('../src/receiver/runtime/gain-adjuster.js');
  const pending = Promise.withResolvers();
  const controller = new AbortController();
  let published = false;
  const adjuster = new GainAdjuster(
    { sampleRate: 2048000 },
    { observe: () => 14.4 },
    {
      setGain: () => pending.promise,
    },
    {
      disabled() {},
      gain() {
        published = true;
      },
    },
    controller.signal,
  );
  const running = adjuster.observe({}, 0, () => 524288);
  await Promise.resolve();
  controller.abort();
  pending.resolve();
  await running;
  assert.equal(published, false);
});

test('worker client reuses a single decoder worker until failure or shutdown', async () => {
  const pool = [];
  const client = new WorkerClient(
    7,
    () => {},
    () => {
      const worker = {
        postMessage(request) {
          const { jobId, sessionId, firstSample } = request;
          queueMicrotask(() =>
            this.onmessage({
              data: { jobId, sessionId, firstSample, type: 'decoded', startedAt: 0, result: {} },
            }),
          );
        },
        terminate() {
          this.closed = true;
        },
      };
      pool.push(worker);
      return worker;
    },
  );
  await client.analyze({ bytes: new Uint8Array(2), firstSample: 0 }, { decode: true });
  await client.analyze({ bytes: new Uint8Array(2), firstSample: 1 }, { decode: true });
  assert.equal(pool.length, 1);
  assert.equal(client.jobs.size, 0);
  assert.equal(pool[0].closed, undefined);
  client.cancel();
  assert.equal(pool[0].closed, true);
  assert.equal(client.worker, null);
});

test('gain settling starts at USB completion, including samples acquired during setGain', async () => {
  const { GainAdjuster } = await import('../src/receiver/runtime/gain-adjuster.js');
  let position = 1000,
    changes = 0;
  const adjuster = new GainAdjuster(
    { sampleRate: 1000 },
    { observe: () => 14.4 },
    {
      async setGain() {
        changes++;
        position += 150;
      },
    },
    { gain() {}, disabled: assert.fail },
    new AbortController().signal,
  );
  for (const start of [0, 1250, 1350]) await adjuster.observe({}, start, () => position);
  assert.equal(changes, 2);
  assert.equal(adjuster.settleUntil, 1500);
});
