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

test('monitor and full windows follow the sample clock through transfers', () => {
  const windows = new WindowAssembler(2048000, 500);
  const block = new ArrayBuffer(65536);
  const full = [],
    short = [];
  for (let i = 0; i < 374; i++) {
    const capture = windows.push(block);
    if (capture) {
      full.push([capture.firstSample, capture.capturedAt]);
      structuredClone(capture.bytes, { transfer: [capture.bytes.buffer] });
    } else {
      const monitor = windows.monitor();
      if (monitor) short.push(monitor.firstSample);
    }
  }
  assert.deepEqual(full, [
    [0, 500],
    [187 * 32768, 3492],
  ]);
  assert.deepEqual(
    short.map((n) => n / 32768),
    [32, 96, 219, 283],
  );
});

test('adaptive gain failure disables adjustment while keeping monitor measurements', async () => {
  const { Monitor } = await import('../src/receiver/runtime/monitor.js');
  const measured = [],
    disabled = [];
  let attempts = 0;
  const monitor = new Monitor(
    { analyze: async () => ({ metrics: {} }) },
    { sampleRate: 2048000 },
    { observe: () => 14.4 },
    {
      async setGain() {
        attempts++;
        throw new Error('Gain unavailable');
      },
    },
    {
      measured: (_, first) => measured.push(first),
      disabled: (error) => disabled.push(error.message),
    },
    new AbortController().signal,
  );
  for (const firstSample of [0, 32768]) await monitor.sample({ monitor: () => ({ firstSample }) });
  assert.deepEqual(measured, [0, 32768]);
  assert.deepEqual(disabled, ['Gain unavailable']);
  assert.equal(attempts, 1);
});

test('in-flight gain adjustment cannot publish after stop', async () => {
  const { Monitor } = await import('../src/receiver/runtime/monitor.js');
  const pending = Promise.withResolvers();
  const controller = new AbortController();
  let published = false;
  const monitor = new Monitor(
    { analyze: async () => ({ metrics: {} }) },
    { sampleRate: 2048000 },
    { observe: () => 14.4 },
    {
      setGain: () => pending.promise,
    },
    {
      measured() {},
      gain() {
        published = true;
      },
    },
    controller.signal,
  );
  const running = monitor.sample({ monitor: () => ({ firstSample: 0 }) });
  await Promise.resolve();
  controller.abort();
  pending.resolve();
  await running;
  assert.equal(published, false);
});

test('decoder and monitor keep independent workers until failure or shutdown', async () => {
  const pool = [];
  const client = new WorkerClient(
    7,
    () => {},
    () => {
      const worker = {
        postMessage(request) {
          const { jobId, sessionId, firstSample, options } = request;
          const type = options.decode ? 'decoded' : 'monitored';
          queueMicrotask(() =>
            this.onmessage({
              data: { jobId, sessionId, firstSample, type, startedAt: 0, result: {} },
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
  const run = (decode) => client.analyze({ bytes: new Uint8Array(2), firstSample: 0 }, { decode });
  await Promise.all([run(true), run(false)]);
  await Promise.all([run(true), run(false)]);
  assert.equal(pool.length, 2);
  assert.equal(client.jobs.size, 0);
  assert.ok(pool.every((w) => !w.closed));
  client.cancel();
  assert.ok(pool.every((w) => w.closed));
  assert.equal(client.workers.size, 0);
});
