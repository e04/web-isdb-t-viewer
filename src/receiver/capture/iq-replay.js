// Expose a finite CU8 recording through the same read interface as the tuner.
// Return null on a partial or exhausted final block so the scheduler can drain.
export class IQReplay {
  constructor(bytes, { realtime = false, now = () => performance.now() } = {}) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength % 2)
      throw new Error('Expected CU8 IQ pairs');
    this.bytes = bytes;
    this.now = now;
    this.realtime = realtime;
    this.waiting = new Map();
    this.resetBuffer();
  }
  async open() {
    this.resetBuffer();
  }
  async setGain() {}
  async setCenterFrequency(hz) {
    return hz;
  }
  async setSampleRate(rate) {
    this.rate = rate;
    return rate;
  }
  resetBuffer() {
    this.position = 0;
    this.start = this.now();
    this.closed = false;
  }
  async readSamples(count) {
    if (this.closed) throw new Error('Replay stopped');
    const from = this.position;
    const end = from + 2 * count;
    this.position = end;
    if (end > this.bytes.length) return null;
    if (this.realtime) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => {
            this.waiting.delete(reject);
            resolve();
          },
          this.start + (end * 500) / this.rate - this.now(),
        );
        this.waiting.set(reject, timer);
      });
    }
    return new Uint8Array(this.bytes.subarray(from, end)).buffer;
  }
  async abort() {
    this.closed = true;
    for (const [reject, timer] of this.waiting) {
      clearTimeout(timer);
      reject(new Error('Replay stopped'));
    }
    this.waiting.clear();
  }
}
