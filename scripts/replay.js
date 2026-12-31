// Local development only. Exercise the same Web Workers and WebCodecs player as live reception.
import { syntheticIQ } from '../tests/synthetic-iq.js';
import { Receiver } from '../src/receiver/receiver.js';
import { IQReplay } from '../src/receiver/capture/iq-replay.js';
import { WINDOW_BLOCKS } from '../src/receiver/capture/windows.js';
import { attachWebCodecsPlayer } from '../src/media/webcodecs-player.ts';

const start = document.querySelector('#start');
const stop = document.querySelector('#stop');
const status = document.querySelector('#status');
const results = document.querySelector('#results');
function freshCanvas() {
  const previous = document.querySelector('canvas');
  const canvas = previous.cloneNode(false);
  previous.replaceWith(canvas);
  return canvas;
}
const record = (value) => (results.textContent += JSON.stringify(value) + '\n');
let receiver;
function noise() {
  const bytes = new Uint8Array(749 * 65536);
  let seed = 42;
  for (let i = 0; i < bytes.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    bytes[i] = 96 + (seed >>> 26);
  }
  return bytes;
}

start.onclick = async () => {
  start.disabled = true;
  results.textContent = '';
  try {
    const file = document.querySelector('#file').files[0];
    const qpsk = document.querySelector('#source').value === 'qpsk';
    status.textContent = 'Preparing samples';
    const bytes = file
      ? new Uint8Array(await file.arrayBuffer())
      : qpsk
        ? syntheticIQ(749 * 32768)
        : noise();
    if (bytes.length < WINDOW_BLOCKS * 65536)
      throw new Error('Need at least one complete 256 ms chunk');
    const device = new IQReplay(bytes, { realtime: true });
    let previous,
      source,
      dispose,
      lastLatency = 0;
    const runs = [];
    const started = performance.now();
    let reportedFirstFrame = false;
    receiver = new Receiver(
      (state) => {
        status.textContent = state.status;
        if (source !== state.stream) {
          dispose?.();
          source = state.stream;
          const stream = source;
          const handle =
            stream &&
            attachWebCodecsPlayer(freshCanvas(), stream, {
              report: record,
              initialMuted: true,
              onStateChange: (playerState) => {
                if (playerState.hasVideo && !reportedFirstFrame) {
                  reportedFirstFrame = true;
                  record({ firstPlayingMs: performance.now() - started });
                }
              },
            });
          dispose = handle ? () => handle.dispose() : undefined;
        }
        const { transport, decodeMs, waitMs, workerStartupMs, dropped, recoveries } = state;
        if (transport && transport !== previous) {
          previous = transport;
          runs.push(decodeMs);
          record({ transport, decodeMs, waitMs, workerStartupMs, dropped, recoveries });
        }
        if (state.latency && state.latency !== lastLatency) {
          lastLatency = state.latency;
          record({
            firstSample: transport.firstSample,
            windowStartToTransportMs: state.latency * 1000,
          });
        }
        if (state.status === 'Replay finished') {
          runs.sort((a, b) => a - b);
          const percentile = (p) => runs[Math.ceil(p * runs.length) - 1];
          record({
            windows: runs.length,
            p50: percentile(0.5),
            p95: percentile(0.95),
            dropped,
            recoveries,
            error: state.error,
          });
        }
      },
      { select: async () => device },
    );
    stop.disabled = false;
    await receiver.request({ channel: 27, gain: 'auto' });
  } catch (error) {
    status.textContent = String(error);
    start.disabled = false;
  }
};
stop.onclick = async () => {
  await receiver.stop();
  receiver = null;
  stop.disabled = true;
  start.disabled = false;
};
window.addEventListener('pagehide', () => void receiver?.stop());
