#include "decoder.h"

static float folded[1280], correlation[1280];
static float real[1280], imag[1280];
static void *result[] = {&job.sync, correlation};

// Fit a straight line to unwrapped block peaks, weighting by CP power.
static Sync candidate(int g, int size, int prior, double prediction,
                      double ppm) {
  int period = 1024 + g, blocks = (size + 1 - g) / period;
  memset(folded, 0, sizeof folded);
  Sync s = {.guard = g};
  if (!job.track) {
    cp_fold_notrack(job.iq, g, blocks, period, folded);
    for (int i = 0; i < period; i++)
      if (folded[i] > s.score) {
        s.score = folded[i];
        s.timing = i;
      }
    return s;
  }
  int chunks = nearest(blocks / 128.);
  if (chunks < 1)
    chunks = 1;
  double step = period * (1 + (prior ? ppm : 0) * 1e-6),
         prev = prior ? prediction - nearest(prediction / step) * step : 0;
  double xx = 0, xy = 0, x = 0, y = 0, w = 0;
  for (int c = 0; c < chunks; c++) {
    int first = blocks * c / chunks, end = blocks * (c + 1) / chunks;
    memset(real, 0, sizeof real);
    memset(imag, 0, sizeof imag);
    cp_fold_tiled(job.iq, first * period, g, end - first, period, real, imag);
    double score = 0;
    int peak = 0;
    for (int t = 0; t < period; t++) {
      double v = hypot(real[t], imag[t]) / (end - first);
      if (v > score) {
        score = v;
        peak = t;
      }
      folded[t] += (float)(v / chunks);
    }
    double a = (first + end - 1) / 2.,
           b = peak + nearest((prev - peak) / period) * period;
    if (!c && prior && fabs(b - prev) < g / 3. && score < .55)
      b = .7 * b + .3 * (prev + a * (step - period));
    if (score > .15)
      prev = b;
    double weight = score * score;
    s.score += score / chunks;
    xx += weight * a * a;
    xy += weight * a * b;
    x += weight * a;
    y += weight * b;
    w += weight;
  }
  if (chunks >= 3 && s.score > .15)
    s.ppm = (w * xy - x * y) / fmax(1e-15, w * xx - x * x) / period * 1e6;
  if (fabs(s.ppm) > 100)
    s.ppm = 0;
  if (prior && fabs(ppm - s.ppm) < 5)
    s.ppm = .7 * s.ppm + .3 * ppm;
  double stride = period * (1 + s.ppm * 1e-6);
  double intercept = (y - x * (stride - period)) / fmax(w, 1e-15);
  s.timing = fmod(fmod(intercept, stride) + stride, stride);
  return s;
}
void *synchronize(int guard, double prediction, double ppm, double totalCfo) {
  int size = job.samples - 1024;
  Sync best = {.score = -1};
  double scores[4] = {-1, -1, -1, -1};
  for (int i = -1; i < 4; i++) {
    int g = i < 0 ? guard : 256 >> i;
    if (!job.track && i < 0)
      continue;
    if (i < 0 && g != 256 && g != 128 && g != 64 && g != 32)
      continue;
    if (i >= 0 && job.track && g == guard)
      continue;
    Sync s = candidate(g, size, g == guard, prediction, ppm);
    scores[__builtin_ctz(256 / g)] = s.score;
    if (s.score > best.score) {
      best = s;
      memcpy(correlation, folded, sizeof folded);
    }
    if (i < 0 && s.score > .38)
      break;
  }
  memcpy(best.candidates, scores, sizeof scores);
  double stride = (1024 + best.guard) * (1 + best.ppm * 1e-6);
  double sumRe = 0, sumIm = 0;
  cp_cfo_sum(job.iq, size, (int)best.guard, best.timing, stride, &sumRe, &sumIm);
  best.cfo = atan2(sumIm, sumRe) * RATE / (TAU * 1024);
  if (guard == best.guard && best.score < .5) {
    double spacing = RATE / 1024, delta = totalCfo - best.cfo,
           residual = delta - spacing * nearest(delta / spacing);
    if (fabs(residual) < 30)
      best.cfo += .25 * residual;
  }
  job.sync = best;
  return result;
}
int symbols(void) {
  Sync s = job.sync;
  double stride = (1024 + s.guard) * (1 + s.ppm * 1e-6);
  int count = 0;
  for (double pos = s.timing + s.guard - 8; nearest(pos) + 1024 <= job.samples;
       pos += stride)
    count++;
  job.symbols = count;
  return count;
}
