// @ts-check
/** @typedef {import('./protocol').RuntimeOptions} Runtime */
/** @typedef {import('./protocol').RuntimeEvents} Events */
export class Monitor {
  /**
   * @param {import('./worker-client.js').WorkerClient} client
   * @param {Runtime['options']} options
   * @param {Runtime['controller']} controller
   * @param {Runtime['device']} device
   * @param {{measured:Events['signal'],disabled:Events['disabled'],gain:Events['gain'],error:Events['monitorError']}} callbacks
   * @param {AbortSignal} signal
   */
  constructor(client, options, controller, device, callbacks, signal) {
    this.client = client;
    this.options = options;
    this.controller = controller;
    this.device = device;
    this.callbacks = callbacks;
    this.signal = signal;
    this.busy = false;
    this.settleUntil = 0;
  }
  /** @param {import('../capture/windows.js').WindowAssembler} windows */
  async sample(windows) {
    if (this.busy || this.signal.aborted) return;
    const capture = windows.monitor();
    if (!capture) return;
    this.busy = true;
    try {
      const result = await this.client.analyze(capture, { ...this.options, decode: false });
      if (this.signal.aborted) return;
      this.callbacks.measured(result, capture.firstSample);
      if (!this.controller || capture.firstSample < this.settleUntil) return;
      const target = this.controller.observe(result.metrics);
      if (target === null) return;
      try {
        await this.device.setGain(target);
      } catch (error) {
        this.controller = null;
        if (!this.signal.aborted)
          this.callbacks.disabled(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (this.signal.aborted) return;
      this.settleUntil = windows.position + Math.ceil(this.options.sampleRate * 0.2);
      this.callbacks.gain(target);
    } catch (error) {
      if (!this.signal.aborted)
        this.callbacks.error(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.busy = false;
    }
  }
}
