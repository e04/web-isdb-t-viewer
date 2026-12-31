// AudioWorkletProcessor backed by a stereo PCM ring buffer.
// Uses transferable ArrayBuffers (no SharedArrayBuffer / COI required).

const RING_SECONDS = 4;
const STATUS_INTERVAL_FRAMES = 2048;

export class PcmRingBuffer {
  constructor(capacity) {
    this.capacity = Math.max(1024, capacity | 0);
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readPos = 0;
    this.writePos = 0;
    this.available = 0;
    this.playedFrames = 0;
    this.underruns = 0;
    this.phase = 0;
    this.sourceRate = 0;
    this.lastL = 0;
    this.lastR = 0;
  }

  clear() {
    this.readPos = 0;
    this.writePos = 0;
    this.available = 0;
    this.playedFrames = 0;
    this.phase = 0;
    this.sourceRate = 0;
    this.lastL = 0;
    this.lastR = 0;
  }

  pushSilence(frames) {
    const count = Math.min(Math.max(0, frames | 0), this.capacity - this.available);
    if (count <= 0) return 0;
    this.lastL = this.lastR = 0;
    let remaining = count;
    while (remaining > 0) {
      const chunk = Math.min(remaining, this.capacity - this.writePos);
      this.left.fill(0, this.writePos, this.writePos + chunk);
      this.right.fill(0, this.writePos, this.writePos + chunk);
      this.writePos = (this.writePos + chunk) % this.capacity;
      remaining -= chunk;
    }
    this.available += count;
    return count;
  }

  pushStereo(srcL, srcR, srcRate, dstRate) {
    const srcLen = srcL.length;
    if (srcLen === 0) return 0;

    if (srcRate === dstRate || srcRate <= 0 || dstRate <= 0) {
      this.sourceRate = 0;
      return this.writeRaw(srcL, srcR);
    }

    // Integer phase is measured in units of 1/dstRate input samples.
    // Delay interpolation by one input sample to span adjacent AAC chunks.
    if (this.sourceRate !== srcRate) {
      this.sourceRate = srcRate;
      this.phase = 0;
      this.lastL = srcL[0];
      this.lastR = srcR[0];
    }
    const limit = srcLen * dstRate;
    const outLen = Math.ceil((limit - this.phase) / srcRate);
    const resampledL = new Float32Array(outLen);
    const resampledR = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const idx = Math.floor(this.phase / dstRate);
      const frac = (this.phase % dstRate) / dstRate;
      const l0 = idx ? srcL[idx - 1] : this.lastL;
      const r0 = idx ? srcR[idx - 1] : this.lastR;
      resampledL[i] = l0 + (srcL[idx] - l0) * frac;
      resampledR[i] = r0 + (srcR[idx] - r0) * frac;
      this.phase += srcRate;
    }
    this.phase -= limit;
    this.lastL = srcL[srcLen - 1];
    this.lastR = srcR[srcLen - 1];
    return this.writeRaw(resampledL, resampledR);
  }

  writeRaw(srcL, srcR) {
    const count = srcL.length;
    if (count === 0) return 0;
    // Drop oldest samples if the ring buffer overflows.
    const free = this.capacity - this.available;
    if (count > free) {
      const drop = Math.min(this.available, count - free);
      this.readPos = (this.readPos + drop) % this.capacity;
      this.available -= drop;
      this.playedFrames += drop;
    }
    const toWrite = Math.min(count, this.capacity);
    const srcOffset = count - toWrite;
    let remaining = toWrite;
    let offset = srcOffset;
    while (remaining > 0) {
      const chunk = Math.min(remaining, this.capacity - this.writePos);
      this.left.set(srcL.subarray(offset, offset + chunk), this.writePos);
      this.right.set(srcR.subarray(offset, offset + chunk), this.writePos);
      this.writePos = (this.writePos + chunk) % this.capacity;
      offset += chunk;
      remaining -= chunk;
    }
    this.available += toWrite;
    return toWrite;
  }

  readInto(outL, outR) {
    const frames = outL.length;
    const toRead = Math.min(frames, this.available);
    let offset = 0;
    let remaining = toRead;
    while (remaining > 0) {
      const chunk = Math.min(remaining, this.capacity - this.readPos);
      outL.set(this.left.subarray(this.readPos, this.readPos + chunk), offset);
      if (outR) outR.set(this.right.subarray(this.readPos, this.readPos + chunk), offset);
      this.readPos = (this.readPos + chunk) % this.capacity;
      offset += chunk;
      remaining -= chunk;
    }
    this.available -= toRead;
    this.playedFrames += toRead;

    if (toRead < frames) {
      outL.fill(0, toRead);
      if (outR) outR.fill(0, toRead);
      if (toRead === 0) this.underruns++;
    }
    return toRead;
  }
}

if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class PcmRingProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.ring = new PcmRingBuffer(Math.round(sampleRate * RING_SECONDS));
      this.generation = 0;
      this.sinceLastStatus = 0;
      this.port.onmessage = (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'flush') {
          this.generation = msg.generation;
          this.ring.clear();
          this.postStatus();
          return;
        }
        if (msg.type === 'push') {
          if (msg.silenceFrames > 0) {
            this.ring.pushSilence(msg.silenceFrames);
          }
          const left = new Float32Array(msg.left);
          const right = msg.right ? new Float32Array(msg.right) : left;
          this.ring.pushStereo(left, right, msg.sampleRate, sampleRate);
        }
      };
    }

    postStatus(endFrame = currentFrame) {
      this.port.postMessage({
        type: 'status',
        generation: this.generation,
        contextTime: endFrame / sampleRate,
        playedFrames: this.ring.playedFrames,
        bufferedFrames: this.ring.available,
        underruns: this.ring.underruns,
      });
    }

    process(_inputs, outputs) {
      const output = outputs[0];
      if (!output || output.length === 0) return true;
      const outL = output[0];
      const outR = output.length > 1 ? output[1] : null;
      this.ring.readInto(outL, outR);
      this.sinceLastStatus += outL.length;
      if (this.sinceLastStatus >= STATUS_INTERVAL_FRAMES) {
        this.sinceLastStatus = 0;
        this.postStatus(currentFrame + outL.length);
      }
      return true;
    }
  }

  registerProcessor('pcm-ring-processor', PcmRingProcessor);
}
