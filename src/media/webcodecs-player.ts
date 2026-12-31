import type { LiveTransport } from './live-transport.js';
import type { AudioTrackInfo, CaptionPacket } from './ts-demuxer.ts';
import { AudioOutput, type AudioChannelMode } from './audio-output.ts';
import { MediaEngine, type MediaEngineState } from './media-engine.ts';
import { createMediaWorker } from './media-worker-factory.ts';
import type { MediaWorkerInbound, MediaWorkerOutbound } from './media-worker.ts';

export type { AudioChannelMode, AudioTrackInfo, CaptionPacket };

const BACKGROUND_PUMP_INTERVAL_MS = 250;
const CLOCK_SYNC_INTERVAL_MS = 50;

export interface WebCodecsPlayerState {
  paused: boolean;
  muted: boolean;
  volume: number;
  audioLocked: boolean;
  hasVideo: boolean;
  videoWidth: number;
  videoHeight: number;
  decoderRecoveries: number;
  audioChannelMode: AudioChannelMode;
  isDualMono: boolean;
  audioChannels: number;
  audioTracks: AudioTrackInfo[];
  activeAudioPid: number | null;
}

export interface WebCodecsPlayerHandle {
  dispose: () => void;
  setPaused: (paused: boolean) => void;
  setMuted: (muted: boolean) => void;
  setVolume: (volume: number) => void;
  setAudioChannelMode: (mode: AudioChannelMode) => void;
  setAudioTrack: (pid: number) => void;
  resumeAudio: () => Promise<void>;
  getMediaTimeSec: () => number | undefined;
}

export interface WebCodecsPlayerOptions {
  report: (message: string) => void;
  onStateChange?: (state: WebCodecsPlayerState) => void;
  onCaption?: (packet: CaptionPacket) => void;
  onCaptionReset?: () => void;
  initialMuted?: boolean;
  initialVolume?: number;
  initialAudioChannelMode?: AudioChannelMode;
  startupBufferSec?: number;
  useWorker?: boolean;
  workerFactory?: () => Worker;
}

export function isWebCodecsSupported(): boolean {
  return (
    typeof VideoDecoder !== 'undefined' &&
    typeof EncodedVideoChunk !== 'undefined' &&
    typeof AudioDecoder !== 'undefined' &&
    typeof EncodedAudioChunk !== 'undefined' &&
    typeof AudioContext !== 'undefined'
  );
}

function canUseMediaWorker(canvas: HTMLCanvasElement, useWorker?: boolean): boolean {
  if (useWorker === false) return false;
  return (
    typeof Worker !== 'undefined' &&
    typeof OffscreenCanvas !== 'undefined' &&
    typeof canvas.transferControlToOffscreen === 'function'
  );
}

export function attachWebCodecsPlayer(
  canvas: HTMLCanvasElement,
  source: LiveTransport,
  options: WebCodecsPlayerOptions,
): WebCodecsPlayerHandle {
  if (!isWebCodecsSupported()) {
    throw new Error('WebCodecs API is not supported in this browser');
  }

  let disposed = false;
  let paused = false;
  let muted = options.initialMuted ?? false;
  let volume = options.initialVolume ?? 1;
  let audioChannelMode: AudioChannelMode = options.initialAudioChannelMode ?? 'auto';
  let engineState: MediaEngineState = {
    hasVideo: false,
    videoWidth: 0,
    videoHeight: 0,
    decoderRecoveries: 0,
    isDualMono: false,
    audioChannels: 0,
    audioTracks: [],
    activeAudioPid: null,
  };

  let worker: Worker | null = null;
  let inlineEngine: MediaEngine | null = null;
  let rafId: number | null = null;
  let backgroundTimerId: ReturnType<typeof setInterval> | null = null;
  let clockSyncTimerId: ReturnType<typeof setInterval> | null = null;
  let videoClock: { time: number; measuredAtMs: number } | undefined;

  const isDocumentHidden = (): boolean =>
    typeof document !== 'undefined' && Boolean(document.hidden);

  const notifyState = () => {
    options.onStateChange?.({
      paused,
      muted,
      volume,
      audioLocked: audioOutput.locked,
      hasVideo: engineState.hasVideo,
      videoWidth: engineState.videoWidth,
      videoHeight: engineState.videoHeight,
      decoderRecoveries: engineState.decoderRecoveries,
      audioChannelMode,
      isDualMono: engineState.isDualMono,
      audioChannels: engineState.audioChannels,
      audioTracks: engineState.audioTracks,
      activeAudioPid: engineState.activeAudioPid,
    });
  };

  const syncClockToWorker = () => {
    if (!worker || disposed) return;
    const snap = audioOutput.getClockSnapshot();
    const msg: MediaWorkerInbound = {
      type: 'clock',
      running: snap.running,
      mediaTimeUs: snap.mediaTimeUs,
      bufferedSec: snap.bufferedSec,
      measuredAtMs: performance.timeOrigin + performance.now(),
    };
    worker.postMessage(msg);
  };

  const audioOutput = new AudioOutput(
    {
      initialMuted: muted,
      initialVolume: volume,
      initialAudioChannelMode: audioChannelMode,
    },
    {
      onAudioLockedChange: () => notifyState(),
      onClockSuspended: () => {
        if (worker) {
          worker.postMessage({ type: 'audioSuspended' } satisfies MediaWorkerInbound);
          syncClockToWorker();
        } else {
          inlineEngine?.handleAudioClockSuspended();
        }
      },
      onDrainNeeded: () => {
        if (worker) {
          syncClockToWorker();
          worker.postMessage({ type: 'drainAudio' } satisfies MediaWorkerInbound);
        } else {
          inlineEngine?.pumpAudioDecoder();
        }
      },
    },
  );

  const useWorkerMode = canUseMediaWorker(canvas, options.useWorker);

  if (useWorkerMode) {
    const offscreen = canvas.transferControlToOffscreen();
    worker = (options.workerFactory ?? createMediaWorker)();
    worker.onmessage = (event: MessageEvent<MediaWorkerOutbound>) => {
      if (disposed) return;
      const msg = event.data;
      switch (msg.type) {
        case 'state':
          engineState = msg.state;

          audioOutput.setDualMono(engineState.isDualMono);
          notifyState();
          break;
        case 'videoClock':
          videoClock =
            msg.time === undefined ? undefined : { time: msg.time, measuredAtMs: msg.measuredAtMs };
          break;
        case 'pcm': {
          const channels = msg.buffers.map((buf) => new Float32Array(buf));
          audioOutput.enqueuePcm(
            { channels, sampleRate: msg.sampleRate, timestampUs: msg.timestampUs },
            msg.fallbackVideoTimeSec,
          );
          syncClockToWorker();
          break;
        }
        case 'stopAudio':
          audioOutput.stopScheduled();
          syncClockToWorker();
          break;
        case 'ensureAudio':
          audioOutput.ensureContext();
          syncClockToWorker();
          break;
        case 'caption':
          if (!paused) options.onCaption?.(msg.packet);
          break;
        case 'captionReset':
          options.onCaptionReset?.();
          break;
        case 'report':
          options.report(msg.message);
          break;
      }
    };
    worker.onerror = (event) => {
      if (!disposed) options.report(event.message || 'Media worker error');
    };
    worker.postMessage(
      {
        type: 'init',
        canvas: offscreen,
        startupBufferSec: options.startupBufferSec,
      } satisfies MediaWorkerInbound,
      [offscreen],
    );
    clockSyncTimerId = setInterval(syncClockToWorker, CLOCK_SYNC_INTERVAL_MS);
  } else {
    inlineEngine = new MediaEngine(
      canvas,
      {
        onStateChange: (state) => {
          engineState = state;
          audioOutput.setDualMono(state.isDualMono);
          notifyState();
        },
        onPcm: (chunk, fallbackVideoTimeSec) => {
          audioOutput.enqueuePcm(chunk, fallbackVideoTimeSec);
        },
        onStopAudio: () => audioOutput.stopScheduled(),
        onEnsureAudio: () => {
          audioOutput.ensureContext();
        },
        onCaption: (packet) => options.onCaption?.(packet),
        onCaptionReset: () => options.onCaptionReset?.(),
        onReport: (message) => options.report(message),
        getAudioClock: () => audioOutput.getClockSnapshot(),
      },
      options.startupBufferSec,
    );

    const tick = () => {
      if (disposed) return;
      rafId = requestAnimationFrame(tick);
      inlineEngine?.renderTick();
    };
    rafId = requestAnimationFrame(tick);
    backgroundTimerId = setInterval(() => {
      inlineEngine?.backgroundTick();
    }, BACKGROUND_PUMP_INTERVAL_MS);
  }

  const unsubscribe = source.subscribe(
    (bytes, meta) => {
      if (disposed) return;
      if (worker) {
        const copy = bytes.slice();
        worker.postMessage(
          {
            type: 'transport',
            buffer: copy.buffer,
            byteOffset: copy.byteOffset,
            byteLength: copy.byteLength,
            ...meta,
          } satisfies MediaWorkerInbound,
          [copy.buffer],
        );
      } else {
        inlineEngine?.pushTransport(bytes, meta);
      }
    },
    worker && typeof MessageChannel !== 'undefined'
      ? (port) => {
          worker?.postMessage({ type: 'connectPort', port } satisfies MediaWorkerInbound, [port]);
        }
      : undefined,
  );

  const recoverAudio = () => {
    if (!disposed && !paused && !isDocumentHidden()) void audioOutput.resume();
  };

  const onVisibilityChange = () => {
    if (disposed) return;
    const hidden = isDocumentHidden();
    if (!hidden) recoverAudio();
    if (worker) {
      worker.postMessage({ type: 'hidden', hidden } satisfies MediaWorkerInbound);
    } else {
      inlineEngine?.setHidden(hidden);
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('fullscreenchange', recoverAudio);
  }

  notifyState();

  return {
    setPaused(nextPaused: boolean) {
      if (disposed || paused === nextPaused) return;
      paused = nextPaused;
      videoClock = undefined;
      audioOutput.setPaused(paused);
      if (worker) {
        worker.postMessage({ type: 'paused', paused } satisfies MediaWorkerInbound);
      } else {
        inlineEngine?.setPaused(paused);
      }
      notifyState();
    },
    setMuted(nextMuted: boolean) {
      if (disposed) return;
      muted = nextMuted;
      audioOutput.setMuted(muted);
      notifyState();
    },
    setVolume(nextVolume: number) {
      if (disposed) return;
      volume = Math.max(0, Math.min(1, nextVolume));
      if (volume > 0 && muted) muted = false;
      audioOutput.setVolume(volume);
      notifyState();
    },
    setAudioChannelMode(nextMode: AudioChannelMode) {
      if (disposed || audioChannelMode === nextMode) return;
      audioChannelMode = nextMode;
      audioOutput.setAudioChannelMode(audioChannelMode);
      notifyState();
    },
    setAudioTrack(pid: number) {
      if (disposed || engineState.activeAudioPid === pid) return;
      if (worker) {
        audioOutput.stopScheduled();
        worker.postMessage({ type: 'audioTrack', pid } satisfies MediaWorkerInbound);
      } else {
        inlineEngine?.setAudioTrack(pid);
      }
    },
    async resumeAudio() {
      if (disposed) return;
      await audioOutput.resume();
      syncClockToWorker();
    },
    getMediaTimeSec() {
      if (disposed || paused) return undefined;
      if (worker) {
        const audioUs = audioOutput.getMediaTimeUs();
        if (audioUs !== null) return audioUs / 1_000_000;
        if (!videoClock) return undefined;
        const elapsed = performance.timeOrigin + performance.now() - videoClock.measuredAtMs;
        return videoClock.time + Math.max(0, Math.min(250, elapsed)) / 1000;
      }
      return inlineEngine?.getMediaTimeSec();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        document.removeEventListener('fullscreenchange', recoverAudio);
      }
      if (backgroundTimerId !== null) {
        clearInterval(backgroundTimerId);
        backgroundTimerId = null;
      }
      if (clockSyncTimerId !== null) {
        clearInterval(clockSyncTimerId);
        clockSyncTimerId = null;
      }
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (worker) {
        worker.postMessage({ type: 'dispose' } satisfies MediaWorkerInbound);
        worker.terminate();
        worker = null;
      }
      inlineEngine?.dispose();
      inlineEngine = null;
      audioOutput.dispose();
    },
  };
}
