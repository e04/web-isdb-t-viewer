import { MediaEngine, type MediaEngineState } from './media-engine.ts';
import type { AudioClockSnapshot, PcmChunk } from './audio-output.ts';
import type { CaptionPacket } from './ts-demuxer.ts';

type TransportMessage = import('./live-transport.js').TransportMeta & {
  type: 'transport';
  buffer: ArrayBuffer;
  byteOffset?: number;
  byteLength?: number;
};

export type MediaWorkerInbound =
  | {
      type: 'init';
      canvas: OffscreenCanvas;
      startupBufferSec?: number;
    }
  | TransportMessage
  | {
      type: 'connectPort';
      port: MessagePort;
    }
  | {
      type: 'clock';
      running: boolean;
      mediaTimeUs: number | null;
      bufferedSec: number;
      measuredAtMs: number;
    }
  | { type: 'paused'; paused: boolean }
  | { type: 'hidden'; hidden: boolean }
  | { type: 'audioTrack'; pid: number }
  | { type: 'audioSuspended' }
  | { type: 'drainAudio' }
  | { type: 'dispose' };

export type MediaWorkerOutbound =
  | { type: 'state'; state: MediaEngineState }
  | { type: 'videoClock'; time?: number; measuredAtMs: number }
  | {
      type: 'pcm';
      buffers: ArrayBuffer[];
      sampleRate: number;
      timestampUs: number;
      fallbackVideoTimeSec: number | null;
    }
  | { type: 'stopAudio' }
  | { type: 'ensureAudio' }
  | { type: 'caption'; packet: CaptionPacket }
  | { type: 'captionReset' }
  | { type: 'report'; message: string };

let engine: MediaEngine | null = null;
let rafId: number | null = null;
let renderTimerId: ReturnType<typeof setInterval> | null = null;
let backgroundTimerId: ReturnType<typeof setInterval> | null = null;
let transportPort: MessagePort | null = null;

let clockState: AudioClockSnapshot & { measuredAtMs: number } = {
  running: false,
  mediaTimeUs: null,
  bufferedSec: 0,
  measuredAtMs: 0,
};

function post(message: MediaWorkerOutbound, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    self.postMessage(message, { transfer });
  } else {
    self.postMessage(message);
  }
}

function getInterpolatedAudioClock(): AudioClockSnapshot {
  if (!clockState.running || clockState.mediaTimeUs === null) {
    return {
      running: clockState.running,
      mediaTimeUs: null,
      bufferedSec: clockState.bufferedSec,
    };
  }
  const elapsedSec = Math.max(
    0,
    (performance.timeOrigin + performance.now() - clockState.measuredAtMs) / 1000,
  );
  const remaining = Math.max(0, clockState.bufferedSec - elapsedSec);
  if (remaining <= 0 && elapsedSec > 0.5) {
    return { running: clockState.running, mediaTimeUs: null, bufferedSec: 0 };
  }
  return {
    running: true,
    mediaTimeUs: clockState.mediaTimeUs + elapsedSec * 1_000_000,
    bufferedSec: remaining,
  };
}

function handleTransportMessage(msg: TransportMessage): void {
  if (!engine) return;
  const bytes = new Uint8Array(
    msg.buffer,
    msg.byteOffset ?? 0,
    msg.byteLength ?? msg.buffer.byteLength,
  );
  engine.pushTransport(bytes, msg);
}

function stopLoops(): void {
  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (renderTimerId !== null) {
    clearInterval(renderTimerId);
    renderTimerId = null;
  }
  if (backgroundTimerId !== null) {
    clearInterval(backgroundTimerId);
    backgroundTimerId = null;
  }
}

function startLoops(): void {
  stopLoops();
  let nextClockUpdate = 0;
  const tick = () => {
    if (!engine) return;
    engine.renderTick();
    const now = performance.now();
    if (now >= nextClockUpdate) {
      nextClockUpdate = now + 50;
      post({
        type: 'videoClock',
        time: engine.getMediaTimeSec(),
        measuredAtMs: performance.timeOrigin + now,
      });
    }
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    }
  };
  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(tick);
  } else {
    renderTimerId = setInterval(tick, 16);
  }
  backgroundTimerId = setInterval(() => {
    engine?.backgroundTick();
  }, 250);
}

function disposeWorker(): void {
  stopLoops();
  if (transportPort) {
    transportPort.close();
    transportPort = null;
  }
  engine?.dispose();
  engine = null;
}

self.onmessage = (event: MessageEvent<MediaWorkerInbound>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'init': {
      disposeWorker();
      try {
        engine = new MediaEngine(
          msg.canvas,
          {
            onStateChange: (state) => {
              post({ type: 'state', state });
            },
            onPcm: (chunk: PcmChunk, fallbackVideoTimeSec) => {
              const buffers = chunk.channels.map((plane) => {
                if (plane.byteOffset === 0 && plane.byteLength === plane.buffer.byteLength) {
                  return plane.buffer as ArrayBuffer;
                }
                return plane.slice().buffer as ArrayBuffer;
              });
              post(
                {
                  type: 'pcm',
                  buffers,
                  sampleRate: chunk.sampleRate,
                  timestampUs: chunk.timestampUs,
                  fallbackVideoTimeSec,
                },
                buffers,
              );
            },
            onStopAudio: () => post({ type: 'stopAudio' }),
            onEnsureAudio: () => post({ type: 'ensureAudio' }),
            onCaption: (packet) => {
              const copy = packet.data.slice();
              post(
                {
                  type: 'caption',
                  packet: { ...packet, data: copy },
                },
                [copy.buffer],
              );
            },
            onCaptionReset: () => post({ type: 'captionReset' }),
            onReport: (message) => post({ type: 'report', message }),
            getAudioClock: getInterpolatedAudioClock,
          },
          msg.startupBufferSec,
        );
        startLoops();
        post({ type: 'state', state: engine.getState() });
      } catch (error) {
        post({
          type: 'report',
          message: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }
    case 'transport':
      handleTransportMessage(msg);
      break;
    case 'connectPort':
      if (transportPort) transportPort.close();
      transportPort = msg.port;
      transportPort.onmessage = (portEvent: MessageEvent) => {
        const data = portEvent.data;
        if (data?.type === 'transport' && data.buffer) {
          handleTransportMessage(data);
        }
      };
      break;
    case 'clock':
      clockState = {
        running: msg.running,
        mediaTimeUs: msg.mediaTimeUs,
        bufferedSec: msg.bufferedSec,
        measuredAtMs: msg.measuredAtMs,
      };
      break;
    case 'paused':
      engine?.setPaused(msg.paused);
      break;
    case 'hidden':
      engine?.setHidden(msg.hidden);
      break;
    case 'audioTrack':
      engine?.setAudioTrack(msg.pid);
      break;
    case 'audioSuspended':
      engine?.handleAudioClockSuspended();
      break;
    case 'drainAudio':
      engine?.pumpAudioDecoder();
      break;
    case 'dispose':
      disposeWorker();
      break;
  }
};
