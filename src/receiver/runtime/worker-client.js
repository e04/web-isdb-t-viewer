// @ts-check
const createWorker = () => new Worker(new URL('../worker.js', import.meta.url), { type: 'module' });

export class WorkerClient {
  /**
   * @param {number} sessionId
   * @param {(stage:string)=>void} onProgress
   * @param {()=>Worker} [factory]
   * @param {import('./protocol').RuntimeOptions['getStream']} [getStream]
   */
  constructor(sessionId, onProgress, factory = createWorker, getStream) {
    this.sessionId = sessionId;
    this.onProgress = onProgress;
    this.factory = factory;
    this.getStream = getStream;
    /** @type {import('../../media/live-transport.js').LiveTransport['connectPort']} */
    this.connected = null;
    this.sequence = 0;
    /** @type {Set<()=>void>} */
    this.jobs = new Set();
    /** @type {Worker | null} */
    this.worker = null;
  }
  cancel() {
    for (const cancel of this.jobs) cancel();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
  /**
   * @param {import('./protocol').Capture} capture
   * @param {import('./protocol').JobOptions} options
   * @returns {Promise<import('./protocol').Measurement | import('./protocol').Decoded>}
   */
  analyze({ bytes, firstSample }, options) {
    const jobId = ++this.sequence,
      sessionId = this.sessionId;
    return new Promise((resolve, reject) => {
      const started = performance.timeOrigin + performance.now();
      if (!this.worker) this.connected = null;
      const worker = (this.worker ??= this.factory());
      /** @param {unknown} error @param {import('./protocol').Measurement} [result] */
      const finish = (error, result) => {
        if (!this.jobs.delete(cancel)) return;
        clearTimeout(timer);
        if (error) {
          worker.terminate();
          if (this.worker === worker) this.worker = null;
        } else {
          worker.onmessage = null;
          worker.onerror = null;
          worker.onmessageerror = null;
        }
        if (error || !result) reject(error);
        else resolve(result);
      };
      const cancel = () => finish(new Error('Cancelled'));
      this.jobs.add(cancel);
      const timer = setTimeout(() => finish(new Error('Decoder timed out')), 90000);
      worker.onerror = (event) => finish(new Error(event.message || 'Decoder worker failed'));
      worker.onmessageerror = () => finish(new Error('Invalid decoder message'));
      /** @param {MessageEvent<import('./protocol').JobResponse>} event */
      worker.onmessage = ({ data }) => {
        if (
          !this.jobs.has(cancel) ||
          data.sessionId !== sessionId ||
          data.jobId !== jobId ||
          data.firstSample !== firstSample
        )
          return;
        if (data.type === 'progress') {
          if (options.decode) this.onProgress(data.stage);
        } else if (data.type === 'failure') finish(new Error(data.error));
        else if (data.type === (options.decode ? 'decoded' : 'monitored')) {
          data.result.workerStartupMs = data.startedAt - started;
          finish(null, data.result);
        } else finish(new Error('Unexpected decoder response'));
      };
      try {
        /** @type {import('./protocol').JobRequest} */
        const message = { sessionId, jobId, firstSample, buffer: bytes.buffer, options };
        const connect = this.getStream?.()?.connectPort ?? null;
        message.processTransport = !!this.getStream && options.decode;
        if (message.processTransport && connect !== this.connected) {
          if (connect) {
            const { port1, port2 } = new MessageChannel();
            connect(port1);
            message.transportPort = port2;
          } else message.transportPort = null;
          this.connected = connect;
        }
        worker.postMessage(
          message,
          message.transportPort ? [bytes.buffer, message.transportPort] : [bytes.buffer],
        );
      } catch (error) {
        finish(error);
      }
    });
  }
}
