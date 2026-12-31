// @ts-check
import { WorkerClient } from './worker-client.js';
import { DecodeScheduler } from './decode-scheduler.js';
import { Monitor } from './monitor.js';
import { WindowAssembler } from '../capture/windows.js';
import { readBlocks } from '../capture/source.js';

/** @param {import("./protocol").RuntimeOptions} runtime */
export async function receive({
  device,
  options,
  controller,
  signal,
  sessionId,
  events,
  workerFactory,
}) {
  signal.throwIfAborted();
  const client = new WorkerClient(sessionId, events.stage, workerFactory);
  const scheduler = new DecodeScheduler(client, options, events);
  const close = () => scheduler.close();
  signal.addEventListener('abort', close, { once: true });
  const monitor = new Monitor(
    client,
    options,
    controller,
    device,
    {
      measured: (result, firstSample) => {
        result.metrics.clockPpm = null;
        events.signal(result, firstSample);
      },
      disabled: events.disabled,
      gain: events.gain,
      error: events.monitorError,
    },
    signal,
  );
  try {
    const windows = new WindowAssembler(options.sampleRate, performance.now());
    for await (const data of readBlocks(device, signal)) {
      if (signal.aborted) return;
      const capture = windows.push(data);
      if (capture) {
        void scheduler.enqueue({ ...capture, readyAt: performance.now() });
      } else {
        if (windows.progress !== null) events.progress(windows.progress);
        void monitor.sample(windows);
      }
    }
    await scheduler.idle;
  } finally {
    signal.removeEventListener('abort', close);
    scheduler.close();
  }
}
