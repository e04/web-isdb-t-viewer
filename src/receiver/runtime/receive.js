// @ts-check
import { WorkerClient } from './worker-client.js';
import { DecodeScheduler } from './decode-scheduler.js';
import { GainAdjuster } from './gain-adjuster.js';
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
  getStream,
}) {
  signal.throwIfAborted();
  const client = new WorkerClient(sessionId, events.stage, workerFactory, getStream);
  const windows = new WindowAssembler(options.sampleRate, performance.now());
  const gainAdjuster = new GainAdjuster(
    options,
    controller,
    device,
    {
      disabled: events.disabled,
      gain: events.gain,
    },
    signal,
  );
  const scheduler = new DecodeScheduler(client, options, {
    drop: events.drop,
    error: events.error,
    decoded: (result, capture, timing) => {
      events.decoded(result, capture, timing);
      void gainAdjuster.observe(result.metrics, capture.firstSample, () => windows.position);
    },
  });
  const close = () => scheduler.close();
  signal.addEventListener('abort', close, { once: true });
  try {
    for await (const data of readBlocks(device, signal)) {
      if (signal.aborted) return;
      const capture = windows.push(data);
      if (capture) {
        void scheduler.enqueue({ ...capture, readyAt: performance.now() });
      } else if (windows.progress !== null) {
        events.progress(windows.progress);
      }
    }
    await scheduler.idle;
  } finally {
    signal.removeEventListener('abort', close);
    scheduler.close();
  }
}
