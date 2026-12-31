import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { PcmRingBuffer } from '../src/media/pcm-worklet-processor.js';

test('PcmRingBuffer streams continuous stereo samples, inserts silence on gaps, and handles underruns', () => {
  const ring = new PcmRingBuffer(1024);
  const srcL = Float32Array.from([0.1, 0.2, 0.3, 0.4]);
  const srcR = Float32Array.from([-0.1, -0.2, -0.3, -0.4]);

  ring.pushSilence(2);
  ring.pushStereo(srcL, srcR, 48000, 48000);
  assert.equal(ring.available, 6);

  const outL = new Float32Array(8);
  const outR = new Float32Array(8);
  const read = ring.readInto(outL, outR);
  assert.equal(read, 6);
  assert.equal(ring.available, 0);
  assert.equal(ring.playedFrames, 6);
  assert.deepEqual(
    Array.from(outL).map((v) => Math.round(v * 10) / 10),
    [0, 0, 0.1, 0.2, 0.3, 0.4, 0, 0],
  );
  assert.deepEqual(
    Array.from(outR).map((v) => Math.round(v * 10) / 10),
    [0, 0, -0.1, -0.2, -0.3, -0.4, 0, 0],
  );

  // Subsequent read with empty buffer pads silence and counts underrun.
  ring.readInto(outL, outR);
  assert.equal(ring.underruns, 1);
  assert.ok(outL.every((v) => v === 0));
});

test('PcmRingBuffer resamples 24 kHz one-seg AAC PCM to 48 kHz AudioContext rate', () => {
  const ring = new PcmRingBuffer(2048);
  const srcL = Float32Array.from([0, 0.5, 1.0, 0.5]);
  const srcR = Float32Array.from([0, -0.5, -1.0, -0.5]);
  const written = ring.pushStereo(srcL, srcR, 24000, 48000);
  assert.equal(written, 8);
  const outL = new Float32Array(8);
  const outR = new Float32Array(8);
  ring.readInto(outL, outR);
  assert.ok(Math.abs(outL[0] - 0) < 1e-5);
  assert.ok(Math.abs(outL[3] - 0.25) < 1e-5);
  assert.ok(Math.abs(outL[4] - 0.5) < 1e-5);
  assert.ok(Math.abs(outR[4] + 0.5) < 1e-5);
});

test('AudioOutput routes PCM through AudioWorkletNode without creating AudioBufferSourceNodes', async () => {
  const code = ts.transpileModule(
    readFileSync(new URL('../src/media/audio-output.ts', import.meta.url), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    },
  ).outputText;

  let bufferSourceCount = 0;
  const workletMessages = [];
  let worklet;

  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 1.0;
      this.sampleRate = 48000;
      this.destination = {};
      this.audioWorklet = { addModule: async () => {} };
    }
    addEventListener() {}
    createGain() {
      return { gain: { value: 1, setValueAtTime() {} }, connect() {} };
    }
    createChannelSplitter() {
      return { connect() {} };
    }
    createChannelMerger() {
      return { connect() {} };
    }
    createBufferSource() {
      bufferSourceCount++;
      throw new Error('Should not create AudioBufferSourceNode when AudioWorklet is ready');
    }
    close() {
      return Promise.resolve();
    }
  }

  class FakeAudioWorkletNode {
    constructor() {
      worklet = this;
      this.port = {
        onmessage: null,
        postMessage(msg, transfer) {
          workletMessages.push({ msg, transferCount: transfer?.length ?? 0 });
        },
      };
    }
    connect() {}
    disconnect() {}
  }

  const exports = {};
  vm.runInNewContext(code, {
    exports,
    require: (id) => {
      if (id === './audio-worklet-loader.ts') return { loadPcmWorkletModule: async () => {} };
      throw new Error(`Unexpected require: ${id}`);
    },
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    Float32Array,
    Set,
    Math,
    Promise,
  });

  const output = new exports.AudioOutput({});
  const ctx = output.ensureContext();
  output.enqueuePcm(
    { channels: [new Float32Array(1024)], sampleRate: 24000, timestampUs: 1_000_000 },
    null,
  );
  assert.equal(bufferSourceCount, 0);
  assert.equal(output.getClockSnapshot().running, false);
  await new Promise((r) => setImmediate(r));
  assert.equal(output.usingWorklet, true);
  assert.equal(output.getClockSnapshot().running, true);

  const l = new Float32Array(1024).fill(0.25);
  const r = new Float32Array(1024).fill(-0.25);
  output.enqueuePcm({ channels: [l, r], sampleRate: 24000, timestampUs: 1_042_667 }, null);

  assert.equal(bufferSourceCount, 0);
  const pushes = workletMessages.filter((m) => m.msg.type === 'push');
  assert.equal(pushes.length, 2);
  const push = pushes[0];
  assert.ok(push);
  assert.equal(push.transferCount, 2);
  assert.equal(push.msg.sampleRate, 24000);
  const generation = workletMessages.find((m) => m.msg.type === 'flush').msg.generation;
  ctx.currentTime = 1.05;
  worklet.port.onmessage({
    data: {
      type: 'status',
      generation,
      contextTime: 1.05,
      playedFrames: 1920,
      bufferedFrames: 5888,
    },
  });
  assert.equal(Math.round(output.getMediaTimeUs()), 920000);
  output.stopScheduled();
  worklet.port.onmessage({
    data: {
      type: 'status',
      generation,
      contextTime: 1.06,
      playedFrames: 2048,
      bufferedFrames: 5760,
    },
  });
  assert.equal(output.getMediaTimeUs(), null);
  output.dispose();
});

test('44.1 kHz output retains fractional phase across AAC chunks and resets on flush', () => {
  const pcm = Float32Array.from({ length: 1024 * 100 }, (_, i) => Math.sin(i / 5));
  const render = (size) => {
    const ring = new PcmRingBuffer(200000);
    for (let i = 0; i < pcm.length; i += size) {
      const src = pcm.subarray(i, i + size);
      ring.pushStereo(src, src, 24000, 44100);
    }
    assert.equal(ring.available, 188160);
    const result = new Float32Array(ring.available);
    ring.readInto(result, null);
    ring.clear();
    ring.pushStereo(pcm.subarray(0, 1024), pcm.subarray(0, 1024), 24000, 44100);
    assert.equal(ring.left[0], pcm[0]);
    return result;
  };
  assert.deepEqual(render(1024), render(pcm.length));
});
