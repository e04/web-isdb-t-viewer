// @ts-check
import { GainController, INITIAL_GAIN } from '../runtime/gain-controller.js';
import { receive } from '../runtime/receive.js';
import { LiveTransport } from '../../media/live-transport.js';
import { channels } from '../channels.js';
import { selectDevice, watchDisconnect, tune } from '../../radio/device.js';
import { initialState, lifecycle } from './state.js';

export class ReceiverSession {
  /** @param {(state:import('../types').ReceiverState)=>void} update
   * @param {{select?:(signal:AbortSignal)=>Promise<import("../runtime/protocol").CaptureSource|null>,workerFactory?:()=>Worker}} [dependencies]
   */
  constructor(update, { select = selectDevice, workerFactory } = {}) {
    this.update = update;
    this.select = select;
    this.workerFactory = workerFactory;
    this.state = { ...initialState };
    this.epoch = 0;
    this.queue = Promise.resolve();
    /** @type {import('../types').Configuration|null} */
    this.desired = null;
  }
  /** @param {import('../types').Configuration} config */
  request(config) {
    // Identity distinguishes repeated requests even when their values are identical.
    config = { ...config };
    this.desired = config;
    const closing =
      this.device || this.state.phase === 'Connecting' ? this.shutdown() : this.stopping;
    this.queue = this.queue.then(async () => {
      if (closing) await closing;
      if (this.desired !== config) return;
      const adaptive = config.gain === 'adaptive';
      const gain =
        config.gain === 'adaptive' ? INITIAL_GAIN : config.gain === 'auto' ? null : config.gain;
      await this.connect(gain);
      if (this.desired !== config) return;
      if (!this.device) {
        this.desired = null;
        return;
      }
      void this.start(config.channel, gain, adaptive);
    });
    return this.queue;
  }
  /** @param {Partial<import('../types').Configuration>} patch */
  configure(patch) {
    if (this.desired) return this.request({ ...this.desired, ...patch });
  }
  /** @param {Partial<import('../types').ReceiverState>} patch */
  emit(patch) {
    const previousError = this.state.error;
    this.state = { ...this.state, ...patch, ...(patch.phase ? lifecycle(patch.phase) : {}) };
    if (patch.error && patch.error !== previousError) this.logError(patch.error);
    else this.update(this.state);
  }
  /** @param {string} message */
  log(message) {
    this.emit({ logs: [...this.state.logs.slice(-199), message] });
  }
  /** @param {string} message */
  logError(message) {
    console.error(message);
    this.log(`[ERROR] ${message}`);
  }
  /** @param {LiveTransport} stream @param {string} message */
  recoverPlayback(stream, message) {
    if (!this.state.running || this.state.stream !== stream || stream.closed) return;
    stream.close();
    this.logError(message);
    this.log('Reinitializing playback; waiting for the next keyframe');
    this.emit({ stream: new LiveTransport(), recoveries: this.state.recoveries + 1 });
  }
  /** @param {number|null} gain */
  async connect(gain) {
    if (this.state.busy || this.device) return;
    const epoch = ++this.epoch;
    this.abort = new AbortController();
    this.emit({ phase: 'Connecting', error: '', status: 'Connecting' });
    /** @type {import("../runtime/protocol").CaptureSource | null | undefined} */
    let device;
    try {
      device = await this.select(this.abort.signal);
      if (epoch !== this.epoch) return;
      if (!device) {
        this.emit({ phase: 'Disconnected', status: 'Disconnected' });
        return;
      }
      await device.open({ ppm: 0, gain });
      if (epoch !== this.epoch) {
        await device.abort();
        return;
      }
      this.device = device;
      this.unwatch = watchDisconnect(device, () => {
        if (device !== this.device) return;
        this.emit({ error: 'RTL-SDR disconnected. Reconnect the receiver.' });
        void this.stop();
      });
      this.emit({ phase: 'Ready', status: 'Ready' });
    } catch (error) {
      await device?.abort().catch(() => {});
      if (epoch === this.epoch) {
        this.device = null;
        this.emit({
          phase: 'Disconnected',
          error:
            error instanceof Error
              ? error.name === 'NotFoundError'
                ? ''
                : error.message
              : String(error),
          status: 'Disconnected',
        });
      }
    }
  }
  stop() {
    this.desired = null;
    return this.shutdown();
  }
  shutdown() {
    if (this.stopping) return this.stopping;
    ++this.epoch;
    this.abort?.abort();

    this.state.stream?.close();

    const device = this.device;
    this.device = null;
    this.unwatch?.();
    this.unwatch = null;
    this.emit({
      phase: 'Stopping',
      activeGain: null,
      playbackError: '',
      status: 'Stopping',
      progress: 0,
      stream: null,
      programInformation: null,
    });
    this.stopping = Promise.resolve()
      .then(() => device?.abort())
      .catch((error) => this.log(error.message))
      .finally(() => {
        this.stopping = null;
        this.emit({ phase: 'Disconnected', status: 'Disconnected' });
      });
    return this.stopping;
  }
  /** @param {number} channel @param {number|null} gain */
  async start(channel, gain, adaptive = false) {
    if (!this.device || this.state.busy || this.state.running) return;
    const station = channels.find((station) => station.channel === channel);
    if (!station) {
      this.emit({ error: 'Choose a physical channel from 13 to 52' });
      return;
    }
    const epoch = ++this.epoch,
      device = this.device;
    this.overflow = false;

    this.abort = new AbortController();
    const { signal } = this.abort;
    this.emit({
      ...initialState,
      logs: this.state.logs,
      stream: new LiveTransport(),
      phase: 'Tuning',
      status: 'Tuning',
    });
    const controller = adaptive ? new GainController() : null;
    try {
      const activeGain = controller?.gain ?? gain;
      const options = await tune(device, station.center, activeGain, signal);
      if (signal.aborted) return;
      this.emit({ phase: 'Receiving', status: 'Receiving', activeGain });
      await receive({
        device,
        options,
        controller,
        signal,
        sessionId: epoch,
        workerFactory: this.workerFactory,
        getStream: () => this.state.stream,
        events: {
          drop: () => this.emit({ dropped: this.state.dropped + 1 }),
          decoded: (result, capture, timing) => this.decoded(result, capture, timing),
          error: (error) => this.emit({ error: error.message, status: 'Searching' }),
          stage: (status) => this.emit({ status }),
          signal: (result, firstSample) => this.signalResult(result, firstSample),
          disabled: (error) => this.logError('Adaptive gain disabled: ' + error.message),
          monitorError: (error) => this.log(error.message),
          gain: (activeGain) => this.emit({ activeGain }),
          progress: (progress) => this.emit({ progress }),
        },
      });
      if (!signal.aborted) this.emit({ status: 'Replay finished' });
    } catch (error) {
      if (epoch === this.epoch) {
        this.emit({ error: error instanceof Error ? error.message : String(error) });
        await this.stop();
      }
    }
  }
  /** @param {import('../runtime/protocol').Measurement} signal @param {number} firstSample */
  signalResult({ metrics, points, spectrum }, firstSample) {
    if (this.state.result && firstSample < this.state.result.firstSample) return;
    this.emit({ result: { metrics, points, spectrum, firstSample } });
  }
  /** @param {import('../runtime/protocol').Decoded} result
   * @param {import('../runtime/protocol').FullCapture} capture
   * @param {{decodeMs:number,waitMs:number}} timing */
  decoded(result, capture, timing) {
    const { bytes, ...stats } = result.transport;
    this.signalResult(result, capture.firstSample);
    this.emit({
      workerStartupMs: result.workerStartupMs ?? 0,
      transport: { ...stats, firstSample: capture.firstSample, timings: result.timings },
      ...timing,
    });
    if (!bytes.length && !(result.delivery && stats.validPackets)) {
      this.emit({ status: 'Searching', error: stats.error || 'No valid transport packets' });
      return;
    }
    if (!this.state.stream) return;
    const { servicePid, programInformation = null, discontinuity, groups } = result.delivery ?? {};
    if (discontinuity && this.state.stream)
      this.log('Transport discontinuity: continuing playback across gap');
    if (bytes.length) this.publish(bytes, { servicePid, discontinuity, groups });
    else if (servicePid == null) this.log('Waiting for a one-seg PMT');
    this.emit({
      programInformation,
      error: '',
      status: 'Receiving',
      latency: (performance.now() - capture.capturedAt) / 1000,
    });
  }
  /** @param {Uint8Array} bytes @param {import('../../media/live-transport.js').TransportMeta} [meta] */
  publish(bytes, meta) {
    const { stream } = this.state;
    if (!stream) return;
    if (stream.write(bytes, meta)) {
      if (!stream.size) this.overflow = false;
      return;
    }
    const message = 'Live player is not consuming transport data';
    if (!this.overflow) {
      this.overflow = true;
      this.recoverPlayback(stream, message);
    } else {
      stream.close();
      this.logError(message);
      this.emit({ stream: null, playbackError: message });
    }
  }
}
