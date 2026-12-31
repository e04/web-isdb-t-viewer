// Compare settled, non-overlapping monitor windows. Hold after a reversal
// instead of continuously hunting between two neighbouring gain settings.
const gains = [0, 7.7, 14.4, 20.7, 25.4, 29.7, 32.8, 36.4, 40.2, 43.9, 48, 49.6];
export const INITIAL_GAIN = gains[5];
export class GainController {
  index = 5;
  direction = 1;
  hold = 0;
  scores = [];
  previous = null;
  get gain() {
    return gains[this.index];
  }
  observe(m) {
    if (m.clippedPercent > 0.05) {
      if (this.index === 0) return null;
      this.index--;
      this.direction = -1;
      this.previous = null;
      this.hold = 1;
      this.scores = [];
      return this.gain;
    }
    if (this.hold > 0) {
      this.hold--;
      return null;
    }
    const quality =
      m.pilotCoherence +
      0.5 * m.cpCorrelation +
      (m.pilotCoherence > 0.4 ? Math.max(0, Math.min(25, m.merDb ?? 0)) / 50 : 0);
    this.scores.push(quality);
    if (this.scores.length < 2) return null;
    const score = (this.scores[0] + this.scores[1]) / 2;
    this.scores = [];
    if (this.previous !== null && score < this.previous - 0.04) {
      this.direction *= -1;
      this.hold = 8;
      this.previous = null;
    } else if (
      m.clearQpsk ||
      (this.previous !== null && Math.abs(score - this.previous) < 0.015 && m.pilotCoherence > 0.5)
    ) {
      this.hold = 8;
      this.previous = null;
      return null;
    } else this.previous = score;
    const next = this.index + this.direction;
    if (next >= gains.length) {
      // Weak signals without ADC clipping should stay at max gain rather than
      // hunting downward; clipping above still backs off immediately.
      this.previous = null;
      this.hold = 8;
      return null;
    }
    if (next < 0) {
      this.direction = 1;
      this.previous = null;
      this.hold = 8;
      return null;
    }
    this.index = next;
    return this.gain;
  }
}
