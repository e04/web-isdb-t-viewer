// @ts-check
/** @typedef {import('./protocol').RuntimeOptions} Runtime */
/** @typedef {import('./protocol').RuntimeEvents} Events */

/**
 * Drives adaptive gain control (AGC) directly from the streaming decoder's
 * metrics, eliminating the redundant Monitor Worker and IQ buffer copies.
 */
export class GainAdjuster {
  /**
   * @param {Runtime['options']} options
   * @param {Runtime['controller']} controller
   * @param {Runtime['device']} device
   * @param {{disabled:Events['disabled'],gain:Events['gain']}} callbacks
   * @param {AbortSignal} signal
   */
  constructor(options, controller, device, callbacks, signal) {
    this.options = options;
    this.controller = controller;
    this.device = device;
    this.callbacks = callbacks;
    this.signal = signal;
    this.busy = false;
    this.settleUntil = 0;
  }

  /**
   * @param {import('../types').ReceptionResult['metrics']} metrics
   * @param {number} firstSample
   * @param {() => number} currentSamplePosition
   */
  async observe(metrics, firstSample, currentSamplePosition) {
    if (this.busy || this.signal.aborted || !this.controller) return;
    if (firstSample < this.settleUntil) return;
    const target = this.controller.observe(metrics);
    if (target === null) return;
    this.busy = true;
    try {
      await this.device.setGain(target);
    } catch (error) {
      this.controller = null;
      if (!this.signal.aborted) {
        this.callbacks.disabled(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    } finally {
      this.busy = false;
    }
    if (this.signal.aborted) return;
    this.settleUntil = currentSamplePosition() + Math.ceil(this.options.sampleRate * 0.2);
    this.callbacks.gain(target);
  }
}
