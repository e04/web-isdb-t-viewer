import { TransportPipeline } from '../src/transport/pipeline.js';
import { pmtPackets } from './ts-fixtures.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Receiver } from '../src/receiver/receiver.js';
import { IQReplay } from '../src/receiver/capture/iq-replay.js';
import { WINDOW_BLOCKS } from '../src/receiver/capture/windows.js';

const block = 65536;
const tick = () => new Promise((resolve) => setImmediate(resolve));
test('three consecutive chunks keep the newest waiting capture and ignore a late result', async (t) => {
  const bytes = new Uint8Array(WINDOW_BLOCKS * 3 * block);
  for (let i = 0; i < bytes.length; i += block) bytes.fill((i / block) & 255, i, i + block);
  const jobs = [];
  class DelayedWorker {
    postMessage(message, transfer) {
      this.request = structuredClone(message, { transfer });
      if (message.options.decode) jobs.push(this);
    }
    terminate() {
      this.terminated = true;
    }
    finish() {
      this.onmessage?.({
        data: {
          ...this.request,
          type: 'decoded',
          startedAt: performance.timeOrigin + performance.now(),
          result: {
            metrics: { pilotCoherence: 0 },
            transport: { bytes: new Uint8Array(), error: 'No lock' },
          },
        },
      });
    }
  }
  const receiver = new Receiver(() => {}, { workerFactory: () => new DelayedWorker() });
  const device = (receiver.device = new IQReplay(bytes));
  t.after(async () => {
    await receiver.stop();
  });
  const running = receiver.start(27, null, false);
  await tick();
  assert.equal(receiver.state.dropped, 1);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].request.buffer.byteLength, WINDOW_BLOCKS * block);
  assert.equal(new Uint8Array(jobs[0].request.buffer)[0], 0);
  jobs[0].finish();
  await tick();
  assert.equal(jobs.length, 2);
  const last = new Uint8Array(jobs[1].request.buffer);
  assert.deepEqual(last, bytes.subarray(WINDOW_BLOCKS * 2 * block));
  await receiver.stop();
  await running;
  assert.ok(device.closed && jobs.every((job) => job.terminated));
  const stopped = receiver.state;
  jobs[1].finish();
  await tick();
  assert.equal(receiver.state, stopped);
});

test('stopping during open releases a stale device without publishing it', async (t) => {
  const { default: RtlSdr } = await import('../src/radio/rtlsdr.js');
  const device = new IQReplay(new Uint8Array());
  const opened = Promise.withResolvers();
  device.open = () => opened.promise;
  t.mock.method(RtlSdr, 'getDevices', async () => [device]);
  const receiver = new Receiver(() => {});
  const connecting = receiver.connect(null);
  await tick();
  const stopping = receiver.stop();
  opened.resolve();
  await Promise.all([connecting, stopping]);
  assert.ok(device.closed);
  assert.equal(receiver.state.connected, false);
  assert.equal(receiver.state.status, 'Disconnected');
});

test('replay drains the last decode through PMT selection to a live subscriber', async () => {
  const pmt = pmtPackets()[0];
  const data = new Uint8Array(WINDOW_BLOCKS * block);
  const device = new IQReplay(data);
  const delivered = [];
  let stream;
  class FixtureWorker {
    postMessage({ sessionId, jobId, firstSample, options }) {
      const result = { metrics: { pilotCoherence: 0 }, timings: {} };
      if (options.decode) {
        const { bytes, delivery } = new TransportPipeline().deliver(pmt);
        result.transport = { bytes, validPackets: 1 };
        result.delivery = delivery;
      }
      queueMicrotask(() =>
        this.onmessage?.({
          data: {
            sessionId,
            jobId,
            firstSample,
            startedAt: performance.timeOrigin + performance.now(),
            type: options.decode ? 'decoded' : 'monitored',
            result,
          },
        }),
      );
    }
    terminate() {}
  }
  const receiver = new Receiver(
    (state) => {
      if (state.stream && state.stream !== stream) {
        stream = state.stream;
        stream.subscribe((bytes) => delivered.push(bytes));
      }
    },
    { workerFactory: () => new FixtureWorker(), select: async () => device },
  );
  await receiver.request({ channel: 27, gain: 'auto' });
  await tick();
  assert.equal(receiver.state.status, 'Replay finished');
  assert.equal(receiver.state.programInformation.serviceId, 42);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].length, 188);
  assert.deepEqual(delivered[0], pmt);
  assert.equal(receiver.state.transport.validPackets, 1);
  assert.ok(!('bytes' in receiver.state.transport));
  await receiver.stop();
  assert.equal(stream.closed, true);
});

test('replay uses a fresh canvas on each start after an offscreen transfer', async () => {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const ts = (await import('typescript')).default;
  const code = ts.transpileModule(
    readFileSync(new URL('../scripts/replay.js', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const elements = {
    '#start': {},
    '#stop': {},
    '#status': {},
    '#results': {},
    '#file': { files: [{ arrayBuffer: async () => new ArrayBuffer(WINDOW_BLOCKS * block) }] },
    '#source': {},
  };
  class Canvas {
    cloneNode() {
      return new Canvas();
    }
    replaceWith(next) {
      elements.canvas = next;
    }
  }
  elements.canvas = new Canvas();
  const seen = new Set();
  class ReplayReceiver {
    constructor(update) {
      this.update = update;
    }
    request() {
      this.update({ stream: {} });
    }
    stop() {
      this.update({ stream: null });
    }
  }
  vm.runInNewContext(code, {
    exports: {},
    require: () => ({
      Receiver: ReplayReceiver,
      IQReplay,
      WINDOW_BLOCKS,
      attachWebCodecsPlayer(canvas) {
        seen.add(canvas);
        return { dispose() {} };
      },
    }),
    performance,
    Uint8Array,
    document: { querySelector: (q) => elements[q] },
    window: { addEventListener() {} },
  });
  for (let i = 0; i < 2; i++) {
    await elements['#start'].onclick();
    await elements['#stop'].onclick();
  }
  assert.equal(seen.size, 2);
});
