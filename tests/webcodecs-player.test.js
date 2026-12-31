import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { LiveTransport } from '../src/media/live-transport.js';

function transpile(relativePath) {
  return ts.transpileModule(readFileSync(new URL(relativePath, import.meta.url), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
}

const playerCode = transpile('../src/media/webcodecs-player.ts');
const audioOutputCode = transpile('../src/media/audio-output.ts');
const mediaEngineCode = transpile('../src/media/media-engine.ts');

function createHarness(playerOptions = {}, audioLocked = false) {
  let demuxerCallbacks = null;
  let nowMs = 1000;
  const rafQueue = [];
  const drawnFrames = [];
  const closedFrames = [];
  const videoDecoders = [];
  const audioDecoders = [];
  const scheduledAudio = [];
  const states = [];
  const reports = [];
  let audioContextInstance = null;
  let intervalCallback = null;
  let documentHidden = false;
  const visibilityListeners = [];
  const fullscreenListeners = new Set();
  const selectedAudioPids = [];

  class FakeTsDemuxer {
    constructor(callbacks) {
      demuxerCallbacks = callbacks;
    }
    push() {}
    reset() {}
    selectAudioPid(pid) {
      selectedAudioPids.push(pid);
      demuxerCallbacks?.onAudioTracks?.(
        [
          { pid: 0x102, language: 'jpn' },
          { pid: 0x103, language: 'eng' },
        ],
        pid,
      );
      return true;
    }
  }

  class FakeEncodedVideoChunk {
    constructor(init) {
      Object.assign(this, init);
    }
  }

  class FakeEncodedAudioChunk {
    constructor(init) {
      Object.assign(this, init);
    }
  }

  class FakeVideoDecoder {
    constructor({ output, error }) {
      this.output = output;
      this.error = error;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
      this.configs = [];
      this.chunks = [];
      videoDecoders.push(this);
    }
    configure(config) {
      this.state = 'configured';
      this.configs.push(config);
    }
    decode(chunk) {
      if (this.state !== 'configured') throw new Error('Decoder not configured');
      this.decodeQueueSize++;
      this.chunks.push(chunk);
    }
    close() {
      this.state = 'closed';
    }
  }

  class FakeAudioDecoder {
    constructor({ output, error }) {
      this.output = output;
      this.error = error;
      this.state = 'unconfigured';
      this.decodeQueueSize = 0;
      this.configs = [];
      this.chunks = [];
      audioDecoders.push(this);
    }
    configure(config) {
      this.state = 'configured';
      this.configs.push(config);
    }
    decode(chunk) {
      if (this.state !== 'configured') throw new Error('AudioDecoder not configured');
      this.chunks.push(chunk);
    }
    close() {
      this.state = 'closed';
    }
  }

  class FakeAudioContext {
    constructor() {
      this.state = audioLocked ? 'suspended' : 'running';
      this.currentTime = 10;
      this.destination = {};
      this.closed = false;
      this.gains = [];
      audioContextInstance = this;
    }
    addEventListener(type, cb) {
      if (type === 'statechange') this.onStateChange = cb;
    }
    suspend() {
      audioLocked = true;
      this.state = 'suspended';
      this.onStateChange();
    }
    createGain() {
      const node = {
        gain: {
          value: 1,
          setValueAtTime(v) {
            this.value = v;
          },
        },
        connect() {},
      };
      this.gains.push(node);
      return node;
    }
    createChannelSplitter() {
      return { connect() {} };
    }
    createChannelMerger() {
      return { connect() {} };
    }
    createBuffer(channels, frames, sampleRate) {
      const data = Array.from({ length: channels }, () => new Float32Array(frames));
      return {
        numberOfChannels: channels,
        length: frames,
        sampleRate,
        getChannelData: (ch) => data[ch],
      };
    }
    createBufferSource() {
      const listeners = {};
      const node = {
        buffer: null,
        startedAt: null,
        stopped: false,
        connect() {},
        disconnect() {},
        addEventListener(type, cb) {
          listeners[type] = cb;
        },
        emitEnded() {
          listeners.ended?.();
        },
        start(when) {
          this.startedAt = when;
          scheduledAudio.push(node);
        },
        stop() {
          this.stopped = true;
        },
      };
      return node;
    }
    resume() {
      if (audioLocked) return Promise.resolve();
      this.state = 'running';
      return Promise.resolve();
    }
    close() {
      this.closed = true;
      return Promise.resolve();
    }
  }

  const canvas = {
    transferControlToOffscreen: () => ({}),
    width: 0,
    height: 0,
    getContext() {
      return {
        drawImage(frame, _x, _y, w, h) {
          drawnFrames.push({ timestamp: frame.timestamp, w, h });
        },
      };
    },
  };

  const sandbox = {
    ...(playerOptions.workerFactory && {
      Worker: class {},
      OffscreenCanvas: class {},
      MessageChannel,
    }),
    VideoDecoder: FakeVideoDecoder,
    EncodedVideoChunk: FakeEncodedVideoChunk,
    AudioDecoder: FakeAudioDecoder,
    EncodedAudioChunk: FakeEncodedAudioChunk,
    AudioContext: FakeAudioContext,
    Float32Array,
    Uint8Array,
    performance: { timeOrigin: 10000, now: () => nowMs },
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
    setInterval: (cb) => {
      intervalCallback = cb;
      return 1;
    },
    clearInterval: () => {
      intervalCallback = null;
    },
    document: {
      get hidden() {
        return documentHidden;
      },
      addEventListener(type, cb) {
        if (type === 'fullscreenchange') fullscreenListeners.add(cb);
        if (type === 'visibilitychange') visibilityListeners.push(cb);
      },
      removeEventListener(type, cb) {
        if (type === 'fullscreenchange') fullscreenListeners.delete(cb);
        const idx = visibilityListeners.indexOf(cb);
        if (idx >= 0) visibilityListeners.splice(idx, 1);
      },
    },
    Set,
    Array,
    Math,
    Error,
    Promise,
  };

  const audioOutputExports = {};
  vm.runInNewContext(audioOutputCode, {
    ...sandbox,
    exports: audioOutputExports,
    require: (id) => {
      if (id === './audio-worklet-loader.ts') return { loadPcmWorkletModule: async () => {} };
      throw new Error(`Unexpected require in audio-output: ${id}`);
    },
  });

  const mediaEngineExports = {};
  vm.runInNewContext(mediaEngineCode, {
    ...sandbox,
    exports: mediaEngineExports,
    require: (id) => {
      if (id === './ts-demuxer.ts') return { TsDemuxer: FakeTsDemuxer };
      if (id === './audio-output.ts') return audioOutputExports;
      throw new Error(`Unexpected require in media-engine: ${id}`);
    },
  });

  const exports = {};
  vm.runInNewContext(playerCode, {
    ...sandbox,
    exports,
    require: (id) => {
      if (id === './ts-demuxer.ts') return { TsDemuxer: FakeTsDemuxer };
      if (id === './audio-output.ts') return audioOutputExports;
      if (id === './media-engine.ts') return mediaEngineExports;
      if (id === './media-worker-factory.ts') return { createMediaWorker: () => null };
      throw new Error(`Unexpected require: ${id}`);
    },
  });

  const source = new LiveTransport();
  const handle = exports.attachWebCodecsPlayer(canvas, source, {
    report: (msg) => reports.push(msg),
    onStateChange: (s) => states.push(s),
    startupBufferSec: 0,
    ...playerOptions,
  });

  return {
    handle,
    canvas,
    videoDecoders,
    audioDecoders,
    scheduledAudio,
    drawnFrames,
    closedFrames,
    states,
    reports,
    get audioContext() {
      return audioContextInstance;
    },
    unlockAudio() {
      audioLocked = false;
      return handle.resumeAudio();
    },
    fullscreenChange() {
      for (const cb of fullscreenListeners) cb();
    },
    setHidden(hidden) {
      documentHidden = hidden;
      for (const cb of visibilityListeners) cb();
    },
    tickBackground() {
      intervalCallback?.();
    },
    emitVideo: (unit) => demuxerCallbacks.onVideo(unit),
    emitAudio: (unit) => demuxerCallbacks.onAudio(unit),
    emitAudioTracks: (tracks, pid) => demuxerCallbacks.onAudioTracks?.(tracks, pid),
    emitVideoDiscontinuity: () => demuxerCallbacks.onVideoDiscontinuity(),
    selectedAudioPids,
    makeFrame: (timestamp, width = 320, height = 180) => ({
      timestamp,
      displayWidth: width,
      displayHeight: height,
      codedWidth: width,
      codedHeight: height,
      close() {
        closedFrames.push(timestamp);
      },
    }),
    tickRaf(advanceMs) {
      nowMs += advanceMs;
      const cb = rafQueue.shift();
      if (cb) cb();
    },
  };
}

test('WebCodecs player waits for keyframe, renders frame, and closes frames cleanly', () => {
  const h = createHarness();

  // Delta frame before keyframe must be skipped
  h.emitVideo({
    data: new Uint8Array([1, 2]),
    keyframe: false,
    timestampUs: 1_000_000,
    durationUs: 66733,
    codec: 'avc1.42e00d',
    codedWidth: 320,
    codedHeight: 180,
  });
  assert.equal(h.videoDecoders.length, 0);

  // Keyframe is decoded
  h.emitVideo({
    data: new Uint8Array([3, 4]),
    keyframe: true,
    timestampUs: 1_066_733,
    durationUs: 66733,
    codec: 'avc1.42e00d',
    codedWidth: 320,
    codedHeight: 180,
  });
  assert.equal(h.videoDecoders.length, 1);
  assert.equal(h.videoDecoders[0].chunks.length, 1);
  assert.equal(h.videoDecoders[0].chunks[0].type, 'key');

  // Output decoded frame and advance clock past TARGET_AUDIO_LEAD_SEC (250ms)
  h.videoDecoders[0].output(h.makeFrame(1_066_733));
  h.tickRaf(0);
  assert.equal(h.drawnFrames.length, 0);

  h.tickRaf(300);
  assert.equal(h.drawnFrames.length, 1);
  assert.equal(h.drawnFrames[0].w, 320);
  assert.equal(h.drawnFrames[0].h, 180);
  assert.deepEqual(h.closedFrames, [1_066_733]);
  assert.equal(h.states.at(-1).hasVideo, true);

  h.handle.dispose();
  assert.equal(h.videoDecoders[0].state, 'closed');
});

test('3-second RF burst is buffered and paced into VideoDecoder without dropping frames', () => {
  const h = createHarness({ startupBufferSec: 1.0 });
  const frameUs = 66733;

  // Burst 45 frames (~3 seconds) at once, mimicking a single 187-block RF window
  for (let i = 0; i < 45; i++) {
    h.emitVideo({
      data: new Uint8Array([i]),
      keyframe: i === 0 || i === 15 || i === 30,
      timestampUs: 1_000_000 + i * frameUs,
      durationUs: frameUs,
      codec: 'avc1.42e00d',
      codedWidth: 320,
      codedHeight: 180,
    });
    // Simulate decoder immediately outputting each decoded frame
    const dec = h.videoDecoders[0];
    if (dec) {
      while (dec.chunks.length > (dec._emitted ?? 0)) {
        const chunk = dec.chunks[dec._emitted ?? 0];
        dec._emitted = (dec._emitted ?? 0) + 1;
        dec.decodeQueueSize = Math.max(0, dec.decodeQueueSize - 1);
        dec.output(h.makeFrame(chunk.timestamp));
      }
    }
  }

  // Only MAX_INFLIGHT_VIDEO (8) frames should have been fed initially — none dropped
  assert.equal(h.videoDecoders.length, 1);
  assert.equal(h.videoDecoders[0].chunks.length, 8);

  // Render through the entire 3-second burst smoothly
  h.tickRaf(0);
  h.tickRaf(130);
  for (let step = 0; step < 50; step++) {
    const dec = h.videoDecoders[0];
    while (dec.chunks.length > (dec._emitted ?? 0)) {
      const chunk = dec.chunks[dec._emitted ?? 0];
      dec._emitted = (dec._emitted ?? 0) + 1;
      dec.decodeQueueSize = Math.max(0, dec.decodeQueueSize - 1);
      dec.output(h.makeFrame(chunk.timestamp));
    }
    h.tickRaf(67);
  }

  assert.equal(h.videoDecoders[0].chunks.length, 45);
  assert.equal(h.drawnFrames.length, 45);
  h.handle.dispose();
});

test('VideoDecoder error self-heals on next keyframe without tearing down playback', () => {
  const h = createHarness();
  const unitBase = {
    data: new Uint8Array([1]),
    durationUs: 66733,
    codec: 'avc1.42e00d',
    codedWidth: 320,
    codedHeight: 180,
  };

  h.emitVideo({ ...unitBase, keyframe: true, timestampUs: 1_000_000 });
  assert.equal(h.videoDecoders.length, 1);

  // Trigger native decoder error
  h.videoDecoders[0].error(new Error('corrupt slice'));
  assert.equal(h.videoDecoders[0].state, 'closed');
  assert.equal(h.states.at(-1).decoderRecoveries, 1);

  // Delta frame after error is skipped until next keyframe
  h.emitVideo({ ...unitBase, keyframe: false, timestampUs: 1_066_733 });
  assert.equal(h.videoDecoders.length, 2);
  assert.equal(h.videoDecoders[1].chunks.length, 0);

  // Next keyframe resumes decoding automatically
  h.emitVideo({ ...unitBase, keyframe: true, timestampUs: 1_133_466 });
  assert.equal(h.videoDecoders[1].chunks.length, 1);
  assert.equal(h.videoDecoders[1].chunks[0].type, 'key');

  h.handle.dispose();
});

test('AudioDecoder schedules Web Audio playback and dispose cleans up queued frames', () => {
  const h = createHarness();
  // Start playback with a video keyframe so audio pump is active
  h.emitVideo({
    data: new Uint8Array([1]),
    keyframe: true,
    timestampUs: 1_000_000,
    durationUs: 66733,
    codec: 'avc1.42e00d',
  });
  h.emitAudio({
    data: new Uint8Array([0x21, 0x10]),
    timestampUs: 1_000_000,
    durationUs: 42667,
    codec: 'mp4a.40.2',
    sampleRate: 24000,
    numberOfChannels: 2,
    description: Uint8Array.from([0x13, 0x10]),
  });

  assert.equal(h.audioDecoders.length, 1);
  assert.equal(h.audioDecoders[0].chunks.length, 1);

  let audioClosed = false;
  h.audioDecoders[0].output({
    numberOfChannels: 2,
    numberOfFrames: 1024,
    sampleRate: 24000,
    timestamp: 1_000_000,
    copyTo() {},
    close() {
      audioClosed = true;
    },
  });

  assert.equal(audioClosed, true);
  assert.equal(h.scheduledAudio.length, 1);
  assert.ok(h.scheduledAudio[0].startedAt > 10);

  // Queue an unrendered video frame, then dispose -> must be closed
  h.videoDecoders[0].output(h.makeFrame(2_000_000));
  h.handle.dispose();
  assert.deepEqual(h.closedFrames, [2_000_000]);
  assert.equal(h.scheduledAudio[0].stopped, true);
});

test('audio continues scheduling in background tab without requestAnimationFrame', () => {
  const h = createHarness();
  h.setHidden(true);

  h.emitVideo({
    data: new Uint8Array([1]),
    keyframe: true,
    timestampUs: 1_000_000,
    durationUs: 66733,
    codec: 'avc1.42e00d',
  });

  // Burst 70 audio frames (~3 seconds at 24 kHz) while hidden and rAF never runs
  const frameUs = Math.round((1024 * 1_000_000) / 24000);
  for (let i = 0; i < 70; i++) {
    h.emitAudio({
      data: new Uint8Array([0x21, i]),
      timestampUs: 1_000_000 + i * frameUs,
      durationUs: frameUs,
      codec: 'mp4a.40.2',
      sampleRate: 24000,
      numberOfChannels: 2,
      description: Uint8Array.from([0x13, 0x10]),
    });
  }

  // Simulate AudioDecoder delivering decoded frames; handleAudioData immediately tops up
  const dec = h.audioDecoders[0];
  let emitted = 0;
  const drainAudio = () => {
    while (dec.chunks.length > emitted) {
      const chunk = dec.chunks[emitted++];
      dec.output({
        numberOfChannels: 2,
        numberOfFrames: 1024,
        sampleRate: 24000,
        timestamp: chunk.timestamp,
        copyTo() {},
        close() {},
      });
    }
  };
  drainAudio();

  // Should have scheduled ~1.5 seconds ahead (~30+ frames) without a single rAF tick
  const initiallyScheduled = h.scheduledAudio.length;
  assert.ok(initiallyScheduled >= 30, `expected >= 30 scheduled frames, got ${initiallyScheduled}`);

  // Advance AudioContext clock and fire 'ended' on played nodes -> refills remaining frames
  h.audioContext.currentTime += 1.5;
  h.scheduledAudio[0].emitEnded();
  drainAudio();

  assert.equal(h.scheduledAudio.length, 70);
  h.handle.dispose();
});

test('audio channel routing auto-selects main on dual mono and switches modes immediately', () => {
  const h = createHarness();
  h.emitVideo({
    data: new Uint8Array([1]),
    keyframe: true,
    timestampUs: 1_000_000,
    durationUs: 66733,
    codec: 'avc1.42e00d',
  });
  // Emit a dual-mono audio unit
  h.emitAudio({
    data: new Uint8Array([0x21, 0x10]),
    timestampUs: 1_000_000,
    durationUs: 42667,
    codec: 'mp4a.40.2',
    sampleRate: 24000,
    numberOfChannels: 2,
    dualMono: true,
    description: Uint8Array.from([0x13, 0x10]),
  });

  // gains: [0]=master, [1]=LL, [2]=LR, [3]=RL, [4]=RR
  const matrix = () => h.audioContext.gains.slice(1, 5).map((g) => g.gain.value);

  // Auto mode with dualMono=true routes Main (L) to both ears
  assert.equal(h.states.at(-1).isDualMono, true);
  assert.deepEqual(matrix(), [1, 1, 0, 0]);

  // Switch to Sub (R) -> routes Right to both ears
  h.handle.setAudioChannelMode('sub');
  assert.equal(h.states.at(-1).audioChannelMode, 'sub');
  assert.deepEqual(matrix(), [0, 0, 1, 1]);

  // Switch to Both (L+R) -> stereo passthrough
  h.handle.setAudioChannelMode('stereo');
  assert.deepEqual(matrix(), [1, 0, 0, 1]);

  // Switch back to Auto on non-dual-mono stream -> stereo passthrough
  h.handle.setAudioChannelMode('auto');
  h.emitAudio({
    data: new Uint8Array([0x21, 0x11]),
    timestampUs: 1_042_667,
    durationUs: 42667,
    codec: 'mp4a.40.2',
    sampleRate: 24000,
    numberOfChannels: 2,
    dualMono: false,
    description: Uint8Array.from([0x13, 0x10]),
  });
  assert.equal(h.states.at(-1).isDualMono, false);
  assert.deepEqual(matrix(), [1, 0, 0, 1]);

  h.handle.dispose();
});

test('setAudioTrack switches demuxer audio PID and resets audio decoder', () => {
  const h = createHarness();
  h.emitAudioTracks(
    [
      { pid: 0x102, language: 'jpn' },
      { pid: 0x103, language: 'eng' },
    ],
    0x102,
  );
  assert.equal(h.states.at(-1).activeAudioPid, 0x102);
  assert.equal(h.states.at(-1).audioTracks.length, 2);

  h.handle.setAudioTrack(0x103);
  assert.deepEqual(h.selectedAudioPids, [0x103]);
  assert.equal(h.states.at(-1).activeAudioPid, 0x103);

  h.handle.dispose();
});

function sendPicture(h, timestampUs) {
  h.emitVideo({
    data: Uint8Array.of(1),
    keyframe: true,
    timestampUs,
    durationUs: 66733,
    codec: 'avc1.42e00d',
  });
  h.videoDecoders[0].output(h.makeFrame(timestampUs));
}

function sendAudio(h, timestampUs) {
  h.emitAudio({
    data: Uint8Array.of(1),
    timestampUs,
    durationUs: 42667,
    codec: 'mp4a.40.2',
    sampleRate: 24000,
    numberOfChannels: 2,
    dualMono: false,
    description: Uint8Array.of(0x13, 0x10),
  });
}

function outputAudio(decoder, index) {
  decoder.output({
    timestamp: decoder.chunks[index].timestamp,
    numberOfFrames: 1024,
    sampleRate: 24000,
    numberOfChannels: 2,
    copyTo() {},
    close() {},
  });
}

test('unlocking audio discards stale AAC without rewinding the video clock', async () => {
  const h = createHarness({}, true);
  sendPicture(h, 1_000_000);
  h.tickRaf(0);
  for (let i = 0; i < 6; i++) {
    sendPicture(h, 2_000_000 + i * 1_000_000);
    h.tickRaf(1000);
  }
  for (let i = 0; i < 150; i++) sendAudio(h, 1_000_000 + i * 42667);
  const before = h.handle.getMediaTimeSec();
  assert.ok(before > 6);
  await h.unlockAudio();
  h.tickRaf(0);
  const decoder = h.audioDecoders[0];
  outputAudio(decoder, 0);
  assert.ok(decoder.chunks[0].timestamp >= before * 1_000_000);
  assert.ok(Math.abs(h.handle.getMediaTimeSec() - before) < 0.001);
  h.handle.dispose();
});

test('live audio recovers when every AAC frame trails the fallback video clock', () => {
  const h = createHarness();
  sendPicture(h, 1_000_000);
  sendAudio(h, 1_000_000);
  outputAudio(h.audioDecoders[0], 0);
  // The output runs dry during the transition but the context stays running.
  h.audioContext.currentTime += 2;
  h.fullscreenChange();
  sendPicture(h, 3_000_000);
  h.tickRaf(2000);
  for (let i = 0; i < 5; i++) {
    sendPicture(h, 3_200_000 + i * 200_000);
    h.tickRaf(200);
    sendAudio(h, 2_200_000 + i * 200_000);
  }
  const decoder = h.audioDecoders.at(-1);
  assert.ok(decoder.chunks.at(-1).timestamp >= 2_600_000);
  // A render tick may occur between decode and PCM delivery.
  sendPicture(h, 4_200_000);
  h.tickRaf(20);
  outputAudio(decoder, decoder.chunks.length - 1);
  assert.equal(h.scheduledAudio.length, 2);
  assert.ok(h.scheduledAudio[1].startedAt > h.audioContext.currentTime);
  h.handle.dispose();
});

test('an AAC timestamp gap leaves silence without advancing the clock over queued sound', () => {
  const h = createHarness();
  sendPicture(h, 1_000_000);
  sendAudio(h, 1_000_000);
  outputAudio(h.audioDecoders[0], 0);
  const before = h.handle.getMediaTimeSec();
  sendAudio(h, 1_542_667);
  outputAudio(h.audioDecoders[0], 1);
  const [first, second] = h.scheduledAudio;
  assert.equal(first.stopped, false);
  assert.ok(Math.abs(second.startedAt - first.startedAt - 0.542667) < 0.00001);
  assert.equal(h.handle.getMediaTimeSec(), before);
  h.handle.dispose();
});

test('fullscreen transitions retry interrupted audio and immediately drain queued AAC', async () => {
  const h = createHarness();
  sendPicture(h, 1_000_000);
  sendAudio(h, 1_000_000);
  outputAudio(h.audioDecoders[0], 0);
  const ctx = h.audioContext;
  let blocked = true;
  let attempts = 0;
  ctx.resume = async () => {
    attempts++;
    if (blocked) throw new Error('temporarily unavailable');
    ctx.state = 'running';
    ctx.onStateChange();
  };
  h.fullscreenChange();
  assert.equal(h.scheduledAudio[0].stopped, false);
  assert.equal(attempts, 0);

  for (const state of ['interrupted', 'suspended']) {
    blocked = true;
    ctx.state = state;
    ctx.onStateChange();
    await Promise.resolve();
    assert.equal(h.states.at(-1).audioLocked, true);
    assert.equal(h.scheduledAudio.at(-1).stopped, true);
    const before = attempts;
    sendAudio(h, 1_500_000);
    assert.equal(attempts, before);
    blocked = false;
    h.fullscreenChange();
    assert.equal(attempts, before + 1);
    assert.equal(h.states.at(-1).audioLocked, false);
    outputAudio(h.audioDecoders.at(-1), 0);
    assert.equal(h.scheduledAudio.at(-1).stopped, false);
  }
  h.handle.dispose();
});

test('fullscreen changes respect pause and visibility recovery respects mute', () => {
  const h = createHarness();
  sendPicture(h, 1_000_000);
  sendAudio(h, 1_000_000);
  h.handle.setPaused(true);
  h.audioContext.state = 'interrupted';
  h.audioContext.onStateChange();
  h.fullscreenChange();
  assert.equal(h.audioContext.state, 'interrupted');
  h.handle.setPaused(false);
  assert.equal(h.audioContext.state, 'running');
  h.handle.setMuted(true);
  h.setHidden(true);
  h.audioContext.state = 'suspended';
  h.setHidden(false);
  assert.equal(h.audioContext.state, 'running');
  assert.equal(h.audioContext.gains[0].gain.value, 0);
  h.handle.dispose();
});

test('suspending an active audio context cancels sound queued on its frozen clock', async () => {
  const h = createHarness();
  sendPicture(h, 1_000_000);
  sendAudio(h, 1_000_000);
  outputAudio(h.audioDecoders[0], 0);
  h.audioContext.suspend();
  assert.equal(h.scheduledAudio[0].stopped, true);
  h.tickRaf(0);
  sendPicture(h, 2_000_000);
  h.tickRaf(1000);
  sendAudio(h, 1_042_667);
  sendAudio(h, 2_000_000);
  await h.unlockAudio();
  h.tickRaf(0);
  assert.equal(h.audioDecoders.at(-1).chunks.at(-1).timestamp, 2_000_000);
  assert.ok(h.handle.getMediaTimeSec() > 1.8);
  h.handle.dispose();
});

test('Pause freezes output while Play resumes live video without another keyframe', () => {
  const h = createHarness();
  const video = {
    data: new Uint8Array([1]),
    durationUs: 66_733,
    codec: 'avc1.42e00d',
  };
  h.emitVideo({ ...video, keyframe: true, timestampUs: 1_000_000 });
  const decoder = h.videoDecoders[0];
  decoder.decodeQueueSize--;
  decoder.output(h.makeFrame(1_000_000));
  h.tickRaf(0);
  h.tickRaf(300);
  assert.equal(h.drawnFrames.length, 1);

  h.handle.setPaused(true);
  h.emitAudio({
    data: new Uint8Array([0x21, 0x10]),
    timestampUs: 1_066_733,
    durationUs: 42_667,
    codec: 'mp4a.40.2',
    sampleRate: 24000,
    numberOfChannels: 2,
    description: Uint8Array.from([0x13, 0x10]),
  });
  assert.equal(h.audioContext.gains[0].gain.value, 0);
  for (let i = 1; i <= 60; i++) {
    const timestampUs = 1_000_000 + i * video.durationUs;
    h.emitVideo({ ...video, keyframe: false, timestampUs });
    assert.equal(decoder.chunks.at(-1).timestamp, timestampUs);
    decoder.decodeQueueSize--;
    decoder.output(h.makeFrame(timestampUs));
    h.tickRaf(video.durationUs / 1000);
  }
  assert.equal(h.drawnFrames.length, 1);
  assert.equal(h.closedFrames.length, 61);

  h.handle.setPaused(false);
  assert.equal(h.audioContext.gains[0].gain.value, 1);
  const timestampUs = 1_000_000 + 61 * video.durationUs;
  h.emitVideo({ ...video, keyframe: false, timestampUs });
  assert.equal(decoder.chunks.at(-1).timestamp, timestampUs);
  decoder.output(h.makeFrame(timestampUs));
  h.tickRaf(video.durationUs / 1000);
  assert.equal(h.drawnFrames.at(-1).timestamp, timestampUs);
  h.handle.dispose();
});

test('worker interpolates audio across different time origins and advances captions without sound', () => {
  let tick,
    callbacks,
    videoSec = 4;
  const self = { postMessage: (msg) => worker.onmessage({ data: msg }) };
  class Engine {
    constructor(_, cb) {
      callbacks = cb;
    }
    getState() {
      return {};
    }
    getMediaTimeSec() {
      return videoSec;
    }
    renderTick() {}
    dispose() {}
  }
  const messages = [];
  const worker = {
    postMessage(msg) {
      messages.push(msg);
      self.onmessage({ data: msg });
    },
    terminate() {},
  };
  let now = 100;
  vm.runInNewContext(transpile('../src/media/media-worker.ts'), {
    self,
    exports: {},
    require: () => ({ MediaEngine: Engine }),
    performance: { timeOrigin: 10900, now: () => now },
    requestAnimationFrame: (cb) => {
      tick = cb;
      return 1;
    },
    cancelAnimationFrame() {},
    setInterval() {
      return 1;
    },
    clearInterval() {},
  });
  const h = createHarness({ workerFactory: () => worker });
  h.tickBackground();
  const measuredAtMs = messages.find((msg) => msg.type === 'clock').measuredAtMs;
  assert.equal(measuredAtMs, 11000);
  worker.postMessage({
    type: 'clock',
    running: true,
    mediaTimeUs: 2_000_000,
    bufferedSec: 1,
    measuredAtMs,
  });
  now += 50;
  assert.equal(callbacks.getAudioClock().mediaTimeUs, 2_050_000);
  worker.postMessage({
    type: 'clock',
    running: false,
    mediaTimeUs: null,
    bufferedSec: 0,
    measuredAtMs,
  });
  h.tickRaf(50);
  tick();
  assert.equal(h.handle.getMediaTimeSec(), 4);
  h.tickRaf(25);
  assert.equal(h.handle.getMediaTimeSec(), 4.025);
  now += 100;
  videoSec = 4.1;
  h.tickRaf(75);
  tick();
  assert.equal(h.handle.getMediaTimeSec(), 4.1);
  h.handle.dispose();
});
