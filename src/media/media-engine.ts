import {
  TsDemuxer,
  type AudioAccessUnit,
  type AudioTrackInfo,
  type CaptionPacket,
  type VideoAccessUnit,
} from './ts-demuxer.ts';
import type { AudioClockSnapshot, PcmChunk } from './audio-output.ts';

// Default startup buffer (~0.5s for 256ms streaming IQ windows) for low-latency playback.
const DEFAULT_STARTUP_BUFFER_SEC = 0.5;
const TARGET_AUDIO_LEAD_SEC = 0.12;
const AUDIO_SCHEDULE_AHEAD_SEC = 1.5;
const MAX_LIVE_LATENCY_US = 3_500_000;
const LIVE_CATCHUP_TARGET_US = 1_500_000;
const AUDIO_CATCHUP_TIMEOUT_MS = 500;
const MAX_INFLIGHT_VIDEO = 8;
const MAX_INFLIGHT_AUDIO = 8;
const MAX_VIDEO_FRAMES = 24;
const MAX_ENCODED_VIDEO_UNITS = 300;
const MAX_ENCODED_AUDIO_UNITS = 600;

export interface MediaEngineState {
  hasVideo: boolean;
  videoWidth: number;
  videoHeight: number;
  decoderRecoveries: number;
  isDualMono: boolean;
  audioChannels: number;
  audioTracks: AudioTrackInfo[];
  activeAudioPid: number | null;
}

export interface MediaEngineCallbacks {
  onStateChange: (state: MediaEngineState) => void;
  onPcm: (chunk: PcmChunk, fallbackVideoTimeSec: number | null) => void;
  onStopAudio: () => void;
  onEnsureAudio: () => void;
  onCaption?: (packet: CaptionPacket) => void;
  onCaptionReset?: () => void;
  onReport: (message: string) => void;
  getAudioClock: () => AudioClockSnapshot;
}

interface QueuedVideoUnit {
  unit: VideoAccessUnit;
  discontinuityBefore: boolean;
}

export type RenderCanvas = HTMLCanvasElement | OffscreenCanvas;
type RenderContext2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/**
 * Core WebCodecs media engine: TS demuxing, VideoDecoder/AudioDecoder pacing,
 * A/V sync, latency recovery, and 2D canvas rendering.
 * Runs either inside a dedicated Media Worker (with OffscreenCanvas) or inline on the main thread.
 */
export class MediaEngine {
  private readonly canvas: RenderCanvas;
  private readonly ctx2d: RenderContext2D;
  private readonly callbacks: MediaEngineCallbacks;
  private readonly startupBufferUs: number;
  private readonly demuxer: TsDemuxer;

  private disposed = false;
  private paused = false;
  private hidden = false;
  private started = false;

  private hasVideo = false;
  private videoWidth = 0;
  private videoHeight = 0;
  private decoderRecoveries = 0;
  private isDualMono = false;
  private audioChannels = 0;
  private audioTracks: AudioTrackInfo[] = [];
  private activeAudioPid: number | null = null;

  private videoDecoder: VideoDecoder | null = null;
  private videoConfigKey = '';
  private waitingForKeyframe = true;
  private pendingVideoDiscontinuity = false;
  private readonly encodedVideoQueue: QueuedVideoUnit[] = [];
  private readonly videoFrames: VideoFrame[] = [];

  private audioDecoder: AudioDecoder | null = null;
  private audioConfigKey = '';
  private readonly encodedAudioQueue: AudioAccessUnit[] = [];

  private fallbackClockOffset: number | null = null;
  private audioCatchupDeadlineMs: number | null = null;

  constructor(
    canvas: RenderCanvas,
    callbacks: MediaEngineCallbacks,
    startupBufferSec = DEFAULT_STARTUP_BUFFER_SEC,
  ) {
    const ctx = canvas.getContext('2d') as RenderContext2D | null;
    if (!ctx) {
      throw new Error('Could not acquire 2D canvas context');
    }
    this.canvas = canvas;
    this.ctx2d = ctx;
    this.callbacks = callbacks;
    this.startupBufferUs = Math.max(0, startupBufferSec * 1_000_000);

    this.demuxer = new TsDemuxer({
      onVideo: (unit) => this.handleVideoUnit(unit),
      onAudio: (unit) => this.handleAudioUnit(unit),
      onCaption: (packet) => {
        if (this.disposed || this.paused) return;
        this.callbacks.onCaption?.(packet);
      },
      onAudioTracks: (tracks, pid) => {
        this.audioTracks = tracks;
        this.activeAudioPid = pid;
        this.notifyState();
      },
      onVideoDiscontinuity: () => {
        this.pendingVideoDiscontinuity = true;
      },
      onAudioDiscontinuity: () => {
        // Audio output accounts for missing frames using the next PTS.
      },
    });
  }

  getState(): MediaEngineState {
    return {
      hasVideo: this.hasVideo,
      videoWidth: this.videoWidth,
      videoHeight: this.videoHeight,
      decoderRecoveries: this.decoderRecoveries,
      isDualMono: this.isDualMono,
      audioChannels: this.audioChannels,
      audioTracks: this.audioTracks,
      activeAudioPid: this.activeAudioPid,
    };
  }

  private notifyState(): void {
    this.callbacks.onStateChange(this.getState());
  }

  pushTransport(bytes: Uint8Array, meta?: import('./live-transport.js').TransportMeta): void {
    if (this.disposed) return;
    try {
      if (meta?.servicePid != null) {
        this.demuxer.setServicePid(meta.servicePid);
      }
      if (meta?.discontinuity) {
        this.demuxer.notifyDiscontinuity();
      }
      if (meta?.groups) this.demuxer.pushMedia(bytes, meta.groups);
      else this.demuxer.push(bytes);
    } catch (error) {
      this.callbacks.onReport(error instanceof Error ? error.message : String(error));
    }
  }

  setPaused(paused: boolean): void {
    if (this.disposed || this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.callbacks.onCaptionReset?.();
    }
  }

  setHidden(hidden: boolean): void {
    if (this.disposed || this.hidden === hidden) return;
    this.hidden = hidden;
    if (!hidden) {
      this.trimVideoToMediaTime();
      this.pumpVideoDecoder();
      this.pumpAudioDecoder();
    }
  }

  setAudioTrack(pid: number): boolean {
    if (this.disposed || this.activeAudioPid === pid) return false;
    if (!this.demuxer.selectAudioPid(pid)) return false;
    this.encodedAudioQueue.length = 0;
    this.callbacks.onStopAudio();
    this.resetAudioDecoder(false);
    return true;
  }

  handleAudioClockSuspended(): void {
    if (this.disposed) return;
    this.resetAudioDecoder(false);
  }

  getMediaTimeSec(): number | undefined {
    if (this.disposed || this.paused || !this.started) return undefined;
    const timeUs = this.getMediaTimeUs();
    return timeUs !== null ? timeUs / 1_000_000 : undefined;
  }

  backgroundTick(): void {
    if (this.disposed) return;
    this.maybeStartPlayback();
    this.pumpAudioDecoder();
    if (this.hidden) {
      this.trimVideoToMediaTime();
    }
  }

  renderTick(): void {
    if (this.disposed) return;

    this.maybeStartPlayback();
    this.pumpAudioDecoder();
    this.pumpVideoDecoder();

    if (!this.started || this.videoFrames.length === 0) return;
    const mediaTimeUs = this.getMediaTimeUs();
    if (mediaTimeUs === null) return;

    let renderIndex = -1;
    for (let i = 0; i < this.videoFrames.length; i++) {
      if (this.videoFrames[i].timestamp <= mediaTimeUs) {
        renderIndex = i;
      } else {
        break;
      }
    }

    if (renderIndex < 0) return;

    for (let i = 0; i < renderIndex; i++) {
      this.videoFrames[i].close();
    }
    const frame = this.videoFrames[renderIndex];
    this.videoFrames.splice(0, renderIndex + 1);

    try {
      // Keep decoding live reference frames while the canvas is frozen.
      if (this.paused) return;
      const w = frame.displayWidth || frame.codedWidth;
      const h = frame.displayHeight || frame.codedHeight;
      if (w > 0 && h > 0 && (this.canvas.width !== w || this.canvas.height !== h)) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      this.ctx2d.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
      if (!this.hasVideo || this.videoWidth !== w || this.videoHeight !== h) {
        this.hasVideo = true;
        this.videoWidth = w;
        this.videoHeight = h;
        this.notifyState();
      }
    } finally {
      frame.close();
    }

    this.pumpVideoDecoder();
  }

  pumpAudioDecoder(): void {
    if (this.disposed || !this.started || this.encodedAudioQueue.length === 0) return;
    this.callbacks.onEnsureAudio();
    const clock = this.callbacks.getAudioClock();
    if (!clock.running || clock.mediaTimeUs !== null) this.audioCatchupDeadlineMs = null;
    if (!clock.running) {
      while (this.encodedAudioQueue.length > MAX_ENCODED_AUDIO_UNITS / 2) {
        this.encodedAudioQueue.shift();
      }
      return;
    }

    const videoTime = this.audioAlignmentTimeSec();
    if (
      videoTime !== null &&
      clock.mediaTimeUs === null &&
      this.encodedAudioQueue[0].timestampUs < videoTime * 1_000_000
    ) {
      this.audioCatchupDeadlineMs ??= performance.now() + AUDIO_CATCHUP_TIMEOUT_MS;
      while (
        this.encodedAudioQueue.length &&
        this.encodedAudioQueue[0].timestampUs < videoTime * 1_000_000
      ) {
        this.encodedAudioQueue.shift();
      }
    }

    while (this.encodedAudioQueue.length > 0) {
      if ((this.audioDecoder?.decodeQueueSize ?? 0) >= MAX_INFLIGHT_AUDIO) break;
      if (clock.bufferedSec >= AUDIO_SCHEDULE_AHEAD_SEC) break;
      const unit = this.encodedAudioQueue.shift()!;
      this.decodeAudioUnit(unit);
    }
  }

  private audioAlignmentTimeSec(): number | null {
    // After an underrun live AAC can permanently trail the video-only clock.
    // Bound catch-up at both decode and PCM delivery, then let audio set the clock.
    if (this.audioCatchupDeadlineMs !== null && performance.now() >= this.audioCatchupDeadlineMs) {
      return null;
    }
    return this.fallbackClockOffset === null
      ? null
      : performance.now() / 1000 - this.fallbackClockOffset;
  }

  private getMediaTimeUs(): number | null {
    const clock = this.callbacks.getAudioClock();
    if (clock.mediaTimeUs !== null) {
      this.fallbackClockOffset = null;
      this.audioCatchupDeadlineMs = null;
      return clock.mediaTimeUs;
    }

    if (this.videoFrames.length === 0) return null;
    const nowSec = performance.now() / 1000;
    const firstPtsSec = this.videoFrames[0].timestamp / 1_000_000;

    if (this.fallbackClockOffset === null) {
      this.fallbackClockOffset = nowSec + TARGET_AUDIO_LEAD_SEC - firstPtsSec;
    } else {
      const currentMediaSec = nowSec - this.fallbackClockOffset;
      if (Math.abs(firstPtsSec - currentMediaSec) > 1.0) {
        this.fallbackClockOffset = nowSec + TARGET_AUDIO_LEAD_SEC - firstPtsSec;
      }
    }

    return (nowSec - this.fallbackClockOffset) * 1_000_000;
  }

  private clearVideoFrames(): void {
    while (this.videoFrames.length > 0) {
      this.videoFrames.pop()?.close();
    }
  }

  private resetVideoDecoder(countRecovery: boolean): void {
    if (this.videoDecoder) {
      try {
        this.videoDecoder.close();
      } catch {
        // Ignore close errors.
      }
      this.videoDecoder = null;
    }
    this.videoConfigKey = '';
    this.waitingForKeyframe = true;
    if (countRecovery) {
      this.decoderRecoveries++;
      this.notifyState();
    }
  }

  private resetAudioDecoder(countRecovery: boolean): void {
    if (this.audioDecoder) {
      try {
        this.audioDecoder.close();
      } catch {
        // Ignore close errors.
      }
      this.audioDecoder = null;
    }
    this.audioConfigKey = '';
    if (countRecovery) {
      this.decoderRecoveries++;
      this.notifyState();
    }
  }

  private insertVideoFrame(frame: VideoFrame): void {
    if (this.disposed) {
      frame.close();
      return;
    }
    let index = this.videoFrames.length;
    while (index > 0 && this.videoFrames[index - 1].timestamp > frame.timestamp) {
      index--;
    }
    this.videoFrames.splice(index, 0, frame);
    while (this.videoFrames.length > MAX_VIDEO_FRAMES) {
      this.videoFrames.shift()?.close();
    }
  }

  private handleAudioData(audioData: AudioData): void {
    try {
      if (this.disposed || !this.started) return;
      const channelCount = audioData.numberOfChannels;
      const frames = audioData.numberOfFrames;
      const sampleRate = audioData.sampleRate;
      if (channelCount <= 0 || frames <= 0 || sampleRate <= 0) return;

      const channels: Float32Array[] = [];
      for (let ch = 0; ch < channelCount; ch++) {
        const plane = new Float32Array(frames);
        audioData.copyTo(plane, { planeIndex: ch, format: 'f32-planar' });
        channels.push(plane);
      }

      this.callbacks.onPcm(
        {
          channels,
          sampleRate,
          timestampUs: audioData.timestamp,
        },
        this.audioAlignmentTimeSec(),
      );
    } finally {
      audioData.close();
    }
    if (!this.disposed) this.pumpAudioDecoder();
  }

  private decodeVideoUnit(unit: VideoAccessUnit): void {
    const configKey = `${unit.codec}:${unit.codedWidth ?? 0}x${unit.codedHeight ?? 0}`;
    if (
      !this.videoDecoder ||
      this.videoDecoder.state === 'closed' ||
      configKey !== this.videoConfigKey
    ) {
      if (this.videoDecoder && this.videoDecoder.state !== 'closed') {
        try {
          this.videoDecoder.close();
        } catch {
          // Ignore close errors.
        }
      }
      this.videoDecoder = new VideoDecoder({
        output: (frame) => this.insertVideoFrame(frame),
        error: () => {
          if (!this.disposed) this.resetVideoDecoder(true);
        },
      });
      try {
        this.videoDecoder.configure({
          codec: unit.codec,
          codedWidth: unit.codedWidth,
          codedHeight: unit.codedHeight,
          optimizeForLatency: true,
        });
        this.videoConfigKey = configKey;
        this.waitingForKeyframe = true;
      } catch (error) {
        this.callbacks.onReport(error instanceof Error ? error.message : String(error));
        this.resetVideoDecoder(true);
        return;
      }
    }

    if (this.waitingForKeyframe) {
      if (!unit.keyframe) return;
      this.waitingForKeyframe = false;
    }

    try {
      this.videoDecoder.decode(
        new EncodedVideoChunk({
          type: unit.keyframe ? 'key' : 'delta',
          timestamp: unit.timestampUs,
          duration: unit.durationUs,
          data: unit.data,
        }),
      );
    } catch {
      this.resetVideoDecoder(true);
    }
  }

  private decodeAudioUnit(unit: AudioAccessUnit): void {
    const configKey = `${unit.codec}:${unit.sampleRate}:${unit.numberOfChannels}:${Array.from(unit.description).join(',')}`;
    if (
      !this.audioDecoder ||
      this.audioDecoder.state === 'closed' ||
      configKey !== this.audioConfigKey
    ) {
      if (this.audioDecoder && this.audioDecoder.state !== 'closed') {
        try {
          this.audioDecoder.close();
        } catch {
          // Ignore close errors.
        }
      }
      this.audioDecoder = new AudioDecoder({
        output: (data) => this.handleAudioData(data),
        error: () => {
          if (!this.disposed) this.resetAudioDecoder(true);
        },
      });
      try {
        this.audioDecoder.configure({
          codec: unit.codec,
          sampleRate: unit.sampleRate,
          numberOfChannels: unit.numberOfChannels,
          description: unit.description,
        });
        this.audioConfigKey = configKey;
      } catch {
        this.resetAudioDecoder(true);
        return;
      }
    }

    try {
      this.audioDecoder.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: unit.timestampUs,
          duration: unit.durationUs,
          data: unit.data,
        }),
      );
    } catch {
      this.resetAudioDecoder(true);
    }
  }

  private trimBeforeFirstKeyframe(): void {
    while (this.encodedVideoQueue.length > 0 && !this.encodedVideoQueue[0].unit.keyframe) {
      this.encodedVideoQueue.shift();
    }
  }

  private maybeStartPlayback(): void {
    if (this.started) return;
    this.trimBeforeFirstKeyframe();
    if (this.encodedVideoQueue.length === 0) return;

    const firstTs = this.encodedVideoQueue[0].unit.timestampUs;
    const lastEntry = this.encodedVideoQueue[this.encodedVideoQueue.length - 1];
    const bufferedUs = lastEntry.unit.timestampUs + lastEntry.unit.durationUs - firstTs;

    if (bufferedUs < this.startupBufferUs) return;

    this.started = true;
    while (
      this.encodedAudioQueue.length > 0 &&
      this.encodedAudioQueue[0].timestampUs < firstTs - 50_000
    ) {
      this.encodedAudioQueue.shift();
    }
    this.pumpAudioDecoder();
  }

  private trimVideoToMediaTime(): void {
    const clock = this.callbacks.getAudioClock();
    if (clock.mediaTimeUs === null) return;
    const mediaTimeUs = clock.mediaTimeUs;

    while (this.videoFrames.length > 1 && this.videoFrames[0].timestamp < mediaTimeUs - 100_000) {
      this.videoFrames.shift()?.close();
    }

    let lastKeyframeIdx = -1;
    for (let i = 0; i < this.encodedVideoQueue.length; i++) {
      const ts = this.encodedVideoQueue[i].unit.timestampUs;
      if (ts > mediaTimeUs) break;
      if (this.encodedVideoQueue[i].unit.keyframe) lastKeyframeIdx = i;
    }
    if (lastKeyframeIdx > 0) {
      this.encodedVideoQueue.splice(0, lastKeyframeIdx);
      this.waitingForKeyframe = true;
    }
  }

  private pumpVideoDecoder(): void {
    if (this.disposed || !this.started) return;
    if (this.hidden) {
      this.trimVideoToMediaTime();
      return;
    }
    while (this.encodedVideoQueue.length > 0) {
      const inFlight = (this.videoDecoder?.decodeQueueSize ?? 0) + this.videoFrames.length;
      if (inFlight >= MAX_INFLIGHT_VIDEO) break;
      const entry = this.encodedVideoQueue.shift()!;
      if (entry.discontinuityBefore) {
        this.waitingForKeyframe = true;
      }
      this.decodeVideoUnit(entry.unit);
    }
  }

  private trimLiveLatency(): void {
    if (!this.started || this.hidden || this.encodedVideoQueue.length < 2) return;
    const mediaTimeUs = this.getMediaTimeUs();
    if (mediaTimeUs === null) return;
    const latestEntry = this.encodedVideoQueue[this.encodedVideoQueue.length - 1];
    const latestTs = latestEntry.unit.timestampUs + latestEntry.unit.durationUs;
    if (latestTs - mediaTimeUs <= MAX_LIVE_LATENCY_US) return;

    const targetStartTs = latestTs - LIVE_CATCHUP_TARGET_US;
    let jumpIdx = -1;
    for (let i = this.encodedVideoQueue.length - 1; i >= 0; i--) {
      if (
        this.encodedVideoQueue[i].unit.keyframe &&
        this.encodedVideoQueue[i].unit.timestampUs <= targetStartTs
      ) {
        jumpIdx = i;
        break;
      }
    }
    if (jumpIdx <= 0) return;

    const jumpTs = this.encodedVideoQueue[jumpIdx].unit.timestampUs;
    this.encodedVideoQueue.splice(0, jumpIdx);
    this.clearVideoFrames();
    this.waitingForKeyframe = true;
    this.fallbackClockOffset = null;
    this.audioCatchupDeadlineMs = null;

    while (
      this.encodedAudioQueue.length > 0 &&
      this.encodedAudioQueue[0].timestampUs < jumpTs - 50_000
    ) {
      this.encodedAudioQueue.shift();
    }
    this.callbacks.onStopAudio();
    this.callbacks.onCaptionReset?.();
    this.pumpAudioDecoder();
  }

  private handleVideoUnit(unit: VideoAccessUnit): void {
    if (this.disposed) return;
    this.encodedVideoQueue.push({ unit, discontinuityBefore: this.pendingVideoDiscontinuity });
    this.pendingVideoDiscontinuity = false;

    if (this.encodedVideoQueue.length > MAX_ENCODED_VIDEO_UNITS) {
      let keepFrom = this.encodedVideoQueue.length - Math.floor(MAX_ENCODED_VIDEO_UNITS / 2);
      while (keepFrom > 0 && !this.encodedVideoQueue[keepFrom].unit.keyframe) keepFrom--;
      if (keepFrom > 0) {
        this.encodedVideoQueue.splice(0, keepFrom);
        this.waitingForKeyframe = true;
      }
    }

    this.maybeStartPlayback();
    this.trimLiveLatency();
    this.pumpVideoDecoder();
  }

  private handleAudioUnit(unit: AudioAccessUnit): void {
    if (this.disposed) return;
    let audioInfoChanged = false;
    if (unit.dualMono !== this.isDualMono) {
      this.isDualMono = unit.dualMono;
      audioInfoChanged = true;
    }
    if (unit.numberOfChannels !== this.audioChannels) {
      this.audioChannels = unit.numberOfChannels;
      audioInfoChanged = true;
    }
    if (audioInfoChanged) {
      this.notifyState();
    }
    this.encodedAudioQueue.push(unit);
    if (this.encodedAudioQueue.length > MAX_ENCODED_AUDIO_UNITS) {
      this.encodedAudioQueue.splice(
        0,
        this.encodedAudioQueue.length - Math.floor(MAX_ENCODED_AUDIO_UNITS / 2),
      );
    }
    this.pumpAudioDecoder();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.encodedVideoQueue.length = 0;
    this.encodedAudioQueue.length = 0;
    this.clearVideoFrames();
    this.resetVideoDecoder(false);
    this.resetAudioDecoder(false);
  }
}
