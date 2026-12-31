// @ts-check

export class DecodeScheduler {
  /**
   * @param {import('./worker-client.js').WorkerClient} client
   * @param {import('./protocol').RuntimeOptions['options']} options
   * @param {Pick<import('./protocol').RuntimeEvents,'decoded'|'error'|'drop'>} callbacks
   */
  constructor(client, options, callbacks, now = () => performance.now()) {
    this.client = client;
    this.options = options;
    this.callbacks = callbacks;
    this.now = now;
    /** @type {import('./protocol').FullCapture|null} */
    this.pending = null;
    this.processing = false;
    this.closed = false;
  }
  close() {
    this.closed = true;
    this.pending = null;
    this.client.cancel();
  }
  /** @param {import('./protocol').FullCapture} capture */
  enqueue(capture) {
    if (this.closed) return;
    if (this.pending) this.callbacks.drop();
    this.pending = capture;
    if (!this.processing) this.idle = this.drain();
    return this.idle;
  }
  async drain() {
    this.processing = true;
    try {
      while (this.pending && !this.closed) {
        const capture = this.pending;
        this.pending = null;
        const started = this.now();
        try {
          const result = await this.client.analyze(capture, {
            ...this.options,
            decode: true,
          });
          if (this.closed) return;
          if (!('transport' in result)) throw new Error('Decoder returned no transport result');
          this.callbacks.decoded(result, capture, {
            decodeMs: this.now() - started,
            waitMs: started - capture.readyAt,
          });
        } catch (error) {
          if (!this.closed)
            this.callbacks.error(error instanceof Error ? error : new Error(String(error)));
        }
      }
    } finally {
      this.processing = false;
    }
  }
}
