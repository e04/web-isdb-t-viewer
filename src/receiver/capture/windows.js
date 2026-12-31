// @ts-check
export const BLOCK_SAMPLES = 32768;
const BLOCK_BYTES = BLOCK_SAMPLES * 2;
const COUNT = 187;

export class WindowAssembler {
  /** @param {number} sampleRate @param {number} startedAt */
  constructor(sampleRate, startedAt) {
    this.count = COUNT;
    this.sampleRate = sampleRate;
    this.startedAt = startedAt;
    this.bytes = new Uint8Array(this.count * BLOCK_BYTES);
    this.index = 0;
    this.firstSample = 0;
  }
  get position() {
    return this.firstSample + this.index * BLOCK_SAMPLES;
  }
  /** @param {ArrayBuffer} data */
  push(data) {
    if (data.byteLength !== BLOCK_BYTES) throw new Error('Short USB read. Reconnect the receiver.');
    this.bytes.set(new Uint8Array(data), this.index++ * BLOCK_BYTES);
    if (this.index !== this.count) return null;
    const { bytes, firstSample } = this;
    this.bytes = new Uint8Array(bytes.length);
    this.index = 0;
    this.firstSample += this.count * BLOCK_SAMPLES;
    return {
      bytes,
      firstSample,
      capturedAt: this.startedAt + (firstSample * 1000) / this.sampleRate,
    };
  }
  get progress() {
    return this.index % 16 === 0 ? (this.index * 100) / this.count : null;
  }
  monitor() {
    if (this.index < 32 || this.index % 64 !== 0) return null;
    return {
      bytes: this.bytes.slice((this.index - 32) * BLOCK_BYTES, this.index * BLOCK_BYTES),
      firstSample: this.position - 32 * BLOCK_SAMPLES,
    };
  }
}
