// @ts-check
const createWorker = () => new Worker(new URL('../worker.js', import.meta.url), { type: 'module' });

export class WorkerClient {
  /** @param {number} sessionId @param {(stage:string)=>void} onProgress */
  constructor(sessionId, onProgress, factory = createWorker) {
    this.sessionId = sessionId;
    this.onProgress = onProgress;
    this.factory = factory;
    this.sequence = 0;
    /** @type {Set<()=>void>} */
    this.jobs = new Set();
    /** @type {Map<boolean,Worker>} */
    this.workers = new Map();
  }
  cancel() {
    for (const cancel of this.jobs) cancel();
    for (const worker of this.workers.values()) worker.terminate();
    this.workers.clear();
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
      // Only the scheduler and monitor can submit work, one job per lane.
      const lane = options.decode;
      const worker = this.workers.get(lane) ?? this.factory();
      this.workers.set(lane, worker);
      /** @param {unknown} error @param {import('./protocol').Measurement} [result] */
      const finish = (error, result) => {
        if (!this.jobs.delete(cancel)) return;
        clearTimeout(timer);
        if (error) {
          worker.terminate();
          this.workers.delete(lane);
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
        worker.postMessage(message, [bytes.buffer]);
      } catch (error) {
        finish(error);
      }
    });
  }
}
