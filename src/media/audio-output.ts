import { loadPcmWorkletModule } from './audio-worklet-loader.ts';

export type AudioChannelMode = 'auto' | 'main' | 'sub' | 'stereo';

export interface PcmChunk {
  channels: Float32Array[];
  sampleRate: number;
  timestampUs: number;
}

export interface AudioClockSnapshot {
  running: boolean;
  mediaTimeUs: number | null;
  bufferedSec: number;
}

export interface AudioOutputCallbacks {
  onAudioLockedChange?: (locked: boolean) => void;
  onClockSuspended?: () => void;
  onDrainNeeded?: () => void;
}

const TARGET_AUDIO_LEAD_SEC = 0.12;
const MAX_LIVE_LATENCY_SEC = 3.5;
const MAX_SYNC_DRIFT_SEC = 0.35;
const AUDIO_PTS_JITTER_SEC = 0.01;
const AUDIO_SCHEDULE_AHEAD_SEC = 1.5;

export class AudioOutput {
  private readonly callbacks: AudioOutputCallbacks;
  private disposed = false;
  private muted: boolean;
  private paused = false;
  private volume: number;
  private audioChannelMode: AudioChannelMode;
  private isDualMono = false;
  private audioLocked = false;
  private triedAutoResume = false;

  private audioContext: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private channelSplitter: ChannelSplitterNode | null = null;
  private gainLL: GainNode | null = null;
  private gainLR: GainNode | null = null;
  private gainRL: GainNode | null = null;
  private gainRR: GainNode | null = null;

  // AudioWorklet PCM ring buffer state (primary path in browsers)
  private workletNode: AudioWorkletNode | null = null;
  private workletReady = false;
  private workletInitStarted = false;
  private workletBufferedFrames = 0;
  private workletPending = false;
  private readonly pendingPcm: { chunk: PcmChunk; fallback: number | null }[] = [];
  private generation = 0;
  private workletStartPts = 0;

  private flushWorklet(): void {
    this.workletNode?.port.postMessage({ type: 'flush', generation: ++this.generation });
    this.workletBufferedFrames = 0;
  }

  // Fallback AudioBufferSourceNode scheduling (when AudioWorklet is unavailable)
  private readonly activeAudioNodes = new Set<AudioBufferSourceNode>();
  private nextAudioTime = 0;
  private audioClockOffset: number | null = null;

  constructor(
    options: {
      initialMuted?: boolean;
      initialVolume?: number;
      initialAudioChannelMode?: AudioChannelMode;
    },
    callbacks: AudioOutputCallbacks = {},
  ) {
    this.muted = options.initialMuted ?? false;
    this.volume = options.initialVolume ?? 1;
    this.audioChannelMode = options.initialAudioChannelMode ?? 'auto';
    this.callbacks = callbacks;
  }

  get locked(): boolean {
    return this.audioLocked;
  }

  get isRunning(): boolean {
    return !this.workletPending && this.audioContext?.state === 'running';
  }

  get usingWorklet(): boolean {
    return this.workletReady && this.workletNode !== null;
  }

  get hasScheduleRoom(): boolean {
    if (!this.audioContext || this.audioContext.state !== 'running') return false;
    if (this.audioClockOffset === null) return true;
    return this.getBufferedSec() < AUDIO_SCHEDULE_AHEAD_SEC;
  }

  get needsAlignment(): boolean {
    if (!this.audioContext) return true;
    return this.audioClockOffset === null || this.nextAudioTime < this.audioContext.currentTime;
  }

  private getBufferedSec(): number {
    if (!this.audioContext || this.audioClockOffset === null) return 0;
    if (this.usingWorklet && this.audioContext.sampleRate > 0) {
      const workletSec = this.workletBufferedFrames / this.audioContext.sampleRate;
      const scheduledSec = Math.max(0, this.nextAudioTime - this.audioContext.currentTime);
      return Math.max(workletSec, scheduledSec);
    }
    return Math.max(0, this.nextAudioTime - this.audioContext.currentTime);
  }

  private initWorklet(ctx: AudioContext): void {
    if (this.workletInitStarted || this.disposed) return;
    if (typeof AudioWorkletNode === 'undefined' || !ctx.audioWorklet) return;
    this.workletInitStarted = true;
    // Keep AAC in the engine queue until exactly one output path is selected.
    this.workletPending = true;
    void loadPcmWorkletModule(ctx)
      .then(() => {
        if (this.disposed || this.audioContext !== ctx || !this.channelSplitter) return;
        const node = new AudioWorkletNode(ctx, 'pcm-ring-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        node.port.onmessage = (event: MessageEvent) => {
          if (this.disposed) return;
          const msg = event.data;
          if (msg?.type === 'status' && msg.generation === this.generation) {
            if (this.audioClockOffset !== null && msg.playedFrames > 0 && msg.bufferedFrames > 0) {
              const offset =
                msg.contextTime - this.workletStartPts - msg.playedFrames / ctx.sampleRate;
              this.nextAudioTime += offset - this.audioClockOffset;
              this.audioClockOffset = offset;
            }
            this.workletBufferedFrames = msg.bufferedFrames ?? 0;
            this.callbacks.onDrainNeeded?.();
          }
        };
        node.connect(this.channelSplitter);
        this.workletNode = node;
        this.workletReady = true;
      })
      .catch(() => {
        // Keep AudioBufferSourceNode fallback if AudioWorklet cannot be loaded.
      })
      .finally(() => {
        this.workletPending = false;
        if (this.disposed) return;
        for (const { chunk, fallback } of this.pendingPcm.splice(0))
          this.enqueuePcm(chunk, fallback);
        this.callbacks.onDrainNeeded?.();
      });
  }

  ensureContext(): AudioContext | null {
    if (this.disposed) return null;
    if (!this.audioContext) {
      this.audioContext = new AudioContext();
      this.gainNode = this.audioContext.createGain();
      this.gainNode.gain.value = this.muted || this.paused ? 0 : this.volume;
      this.gainNode.connect(this.audioContext.destination);

      this.channelSplitter = this.audioContext.createChannelSplitter(2);
      const merger = this.audioContext.createChannelMerger(2);
      this.gainLL = this.audioContext.createGain();
      this.gainLR = this.audioContext.createGain();
      this.gainRL = this.audioContext.createGain();
      this.gainRR = this.audioContext.createGain();

      this.channelSplitter.connect(this.gainLL, 0);
      this.channelSplitter.connect(this.gainLR, 0);
      this.channelSplitter.connect(this.gainRL, 1);
      this.channelSplitter.connect(this.gainRR, 1);

      this.gainLL.connect(merger, 0, 0);
      this.gainRL.connect(merger, 0, 0);
      this.gainLR.connect(merger, 0, 1);
      this.gainRR.connect(merger, 0, 1);
      merger.connect(this.gainNode);
      this.updateChannelRouting();

      this.initWorklet(this.audioContext);

      this.audioContext.addEventListener('statechange', () => {
        if (this.disposed || !this.audioContext) return;
        const locked = this.audioContext.state === 'suspended';
        if (locked && this.audioClockOffset !== null) {
          this.stopScheduled();
          this.callbacks.onClockSuspended?.();
        }
        if (locked !== this.audioLocked) {
          this.audioLocked = locked;
          this.callbacks.onAudioLockedChange?.(locked);
        }
      });
    }
    if (this.audioContext.state === 'suspended') {
      if (!this.triedAutoResume) {
        this.triedAutoResume = true;
        void this.audioContext.resume().catch(() => {
          if (!this.disposed && !this.audioLocked) {
            this.audioLocked = true;
            this.callbacks.onAudioLockedChange?.(true);
          }
        });
      }
      if (!this.audioLocked) {
        this.audioLocked = true;
        this.callbacks.onAudioLockedChange?.(true);
      }
    }
    return this.audioContext;
  }

  private getEffectiveMode(): 'main' | 'sub' | 'stereo' {
    if (this.audioChannelMode === 'auto') {
      return this.isDualMono ? 'main' : 'stereo';
    }
    return this.audioChannelMode;
  }

  private updateGain(): void {
    if (!this.gainNode || !this.audioContext) return;
    this.gainNode.gain.setValueAtTime(
      this.muted || this.paused ? 0 : this.volume,
      this.audioContext.currentTime,
    );
  }

  private updateChannelRouting(): void {
    if (!this.audioContext || !this.gainLL || !this.gainLR || !this.gainRL || !this.gainRR) return;
    const now = this.audioContext.currentTime;
    const mode = this.getEffectiveMode();
    const ll = mode === 'stereo' || mode === 'main' ? 1 : 0;
    const lr = mode === 'main' ? 1 : 0;
    const rl = mode === 'sub' ? 1 : 0;
    const rr = mode === 'stereo' || mode === 'sub' ? 1 : 0;
    this.gainLL.gain.setValueAtTime(ll, now);
    this.gainLR.gain.setValueAtTime(lr, now);
    this.gainRL.gain.setValueAtTime(rl, now);
    this.gainRR.gain.setValueAtTime(rr, now);
  }

  setPaused(paused: boolean): void {
    if (this.disposed) return;
    this.paused = paused;
    if (!paused && this.audioContext?.state === 'suspended') {
      void this.audioContext.resume().catch(() => {});
    }
    this.updateGain();
  }

  setMuted(muted: boolean): void {
    if (this.disposed) return;
    this.muted = muted;
    if (!muted && this.audioContext?.state === 'suspended') {
      void this.audioContext.resume().catch(() => {});
    }
    this.updateGain();
  }

  setVolume(volume: number): void {
    if (this.disposed) return;
    this.volume = Math.max(0, Math.min(1, volume));
    if (this.volume > 0 && this.muted) this.muted = false;
    this.updateGain();
  }

  setAudioChannelMode(mode: AudioChannelMode): void {
    if (this.disposed) return;
    this.audioChannelMode = mode;
    this.updateChannelRouting();
  }

  setDualMono(dualMono: boolean): void {
    if (this.isDualMono === dualMono) return;
    this.isDualMono = dualMono;
    this.updateChannelRouting();
  }

  async resume(): Promise<void> {
    if (this.disposed) return;
    const ctx = this.ensureContext();
    if (ctx && ctx.state === 'suspended') {
      await ctx.resume();
      this.audioLocked = false;
      this.callbacks.onAudioLockedChange?.(false);
    }
  }

  stopScheduled(): void {
    this.pendingPcm.length = 0;
    for (const node of this.activeAudioNodes) {
      try {
        node.stop();
      } catch {
        // Node may already have stopped.
      }
      node.disconnect();
    }
    this.activeAudioNodes.clear();
    this.flushWorklet();
    this.audioClockOffset = null;
    this.nextAudioTime = 0;
  }

  getMediaTimeUs(): number | null {
    if (
      this.audioContext &&
      this.audioContext.state === 'running' &&
      this.audioClockOffset !== null &&
      this.nextAudioTime > this.audioContext.currentTime - 0.5
    ) {
      return (this.audioContext.currentTime - this.audioClockOffset) * 1_000_000;
    }
    return null;
  }

  getClockSnapshot(): AudioClockSnapshot {
    const running = this.isRunning;
    const mediaTimeUs = this.getMediaTimeUs();
    const bufferedSec = running ? this.getBufferedSec() : 0;
    return { running, mediaTimeUs, bufferedSec };
  }

  enqueuePcm(chunk: PcmChunk, fallbackVideoTimeSec: number | null): void {
    if (this.disposed) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.channelSplitter || ctx.state !== 'running') return;
    if (this.workletPending) {
      // Retain any decoder output already in flight when initialization started.
      this.pendingPcm.push({ chunk, fallback: fallbackVideoTimeSec });
      return;
    }

    const inputChannels = chunk.channels.length;
    const frames = chunk.channels[0]?.length ?? 0;
    const sampleRate = chunk.sampleRate;
    if (inputChannels <= 0 || frames <= 0 || sampleRate <= 0) return;

    const now = ctx.currentTime;
    const ptsSec = chunk.timestampUs / 1_000_000;
    const expectedTime =
      this.audioClockOffset !== null ? ptsSec + this.audioClockOffset : -Infinity;
    const gap = expectedTime - this.nextAudioTime;
    let silenceSec = 0;

    if (this.audioClockOffset === null || this.nextAudioTime < now) {
      if (fallbackVideoTimeSec !== null && ptsSec < fallbackVideoTimeSec) return;
      if (fallbackVideoTimeSec !== null && ptsSec - fallbackVideoTimeSec <= MAX_LIVE_LATENCY_SEC) {
        this.audioClockOffset = now - fallbackVideoTimeSec;
        this.nextAudioTime = ptsSec + this.audioClockOffset;
        silenceSec = Math.max(0, this.nextAudioTime - now);
      } else {
        this.nextAudioTime = now + TARGET_AUDIO_LEAD_SEC;
        this.audioClockOffset = this.nextAudioTime - ptsSec;
        silenceSec = TARGET_AUDIO_LEAD_SEC;
      }
      this.flushWorklet();
      this.workletStartPts = ptsSec - silenceSec;
    } else if (gap > MAX_LIVE_LATENCY_SEC || gap < -MAX_SYNC_DRIFT_SEC) {
      this.stopScheduled();
      this.nextAudioTime = now + TARGET_AUDIO_LEAD_SEC;
      this.audioClockOffset = this.nextAudioTime - ptsSec;
      silenceSec = TARGET_AUDIO_LEAD_SEC;
      this.workletStartPts = ptsSec - silenceSec;
    } else if (gap > AUDIO_PTS_JITTER_SEC) {
      this.nextAudioTime = expectedTime;
      silenceSec = gap;
    } else {
      this.audioClockOffset -= gap * 0.05;
    }

    if (this.usingWorklet && this.workletNode) {
      const left = chunk.channels[0].slice();
      const right = inputChannels > 1 ? chunk.channels[1].slice() : left.slice();
      const silenceFrames =
        silenceSec > 0 && ctx.sampleRate > 0 ? Math.round(silenceSec * ctx.sampleRate) : 0;
      this.workletNode.port.postMessage(
        {
          type: 'push',
          left: left.buffer,
          right: right.buffer,
          sampleRate,
          silenceFrames,
        },
        [left.buffer, right.buffer],
      );
      if (ctx.sampleRate > 0) {
        this.workletBufferedFrames +=
          silenceFrames + Math.round((frames * ctx.sampleRate) / sampleRate);
      }
      this.nextAudioTime += frames / sampleRate;
      this.callbacks.onDrainNeeded?.();
      return;
    }

    // Fallback path: AudioBufferSourceNode when AudioWorklet is unavailable.
    const outputChannels = inputChannels === 1 ? 2 : inputChannels;
    const buffer = ctx.createBuffer(outputChannels, frames, sampleRate);
    if (inputChannels === 1) {
      buffer.getChannelData(0).set(chunk.channels[0]);
      buffer.getChannelData(1).set(chunk.channels[0]);
    } else {
      for (let ch = 0; ch < inputChannels; ch++) {
        buffer.getChannelData(ch).set(chunk.channels[ch]);
      }
    }

    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(this.channelSplitter);
    this.activeAudioNodes.add(node);
    node.addEventListener('ended', () => {
      this.activeAudioNodes.delete(node);
      node.disconnect();
      if (!this.disposed) this.callbacks.onDrainNeeded?.();
    });
    node.start(this.nextAudioTime);
    this.nextAudioTime += frames / sampleRate;
    this.callbacks.onDrainNeeded?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopScheduled();
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = null;
      this.workletReady = false;
    }
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
      this.gainNode = null;
      this.channelSplitter = null;
      this.gainLL = null;
      this.gainLR = null;
      this.gainRL = null;
      this.gainRR = null;
    }
  }
}
