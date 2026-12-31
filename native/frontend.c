#include "decoder.h"

Job job;
byte mask[432];
// Tables from gr-isdbt (GPL-3.0-or-later). See isdb-tables.js.
const byte parityTable[273] = {TMCC_H};
static const uint16_t permutation[384] = {FREQUENCY_PERM};
int channels[4][384];
double pilot[432];
static float coefficients[1024 * 64], window[4096];
static double energy;
#define SPEC_FRAMES 16
#define SPEC_BINS 1024
static float spectrumX[4096], spectrumY[4096];
static float spectrumFrames[SPEC_FRAMES * SPEC_BINS];
static float specR[4096], specQ[4096], specPower[4096], specSlice[4096];
static double inputClock, outputClock, origin;
static float tail[128], savedIQ[2560 * 2];
static double status[3];
int16_t carrierHistory[HISTORY * 864];
int carrierHistorySize;
static uintptr_t cursor;
extern byte __heap_base;

static void *take(int bytes) {
  uintptr_t start = cursor;
  cursor += (bytes + 15) & ~15;
  return (void *)start;
}
// Overlap input in the upper half of iq, carriers in the lower half of iq,
// and FEC scratch after carriers. Keep filter and carrier histories outside
// the arena so a larger next chunk cannot invalidate them.
int plan(int samples) {
  if (samples < 262144 || samples > 12288000)
    return 0;
  int n = samples / 2 + 3000, symbols = n / 1056 + 4,
      bits = (symbols + HISTORY) * 768, packedBytes = (bits + 7) / 8 + 16;
  cursor = (uintptr_t)&__heap_base;
  job.points = take(PLOT * 8);
  job.normalized = take(PLOT * 8);
  uintptr_t work = cursor;
  int iqBytes = (n * 8 + 15) & ~15;
  int inputBytes = (samples * 2 + 15) & ~15;
  job.iq = take(iqBytes);
  job.input = (byte *)job.iq + iqBytes - inputBytes;
  uintptr_t end = cursor;
  cursor = work;
  job.carriers = take(symbols * 864 * 4);
  job.soft = take(bits * 2);
  job.bits = take(packedBytes);
  job.packed = take(packedBytes);
  job.packets = take(packedBytes);
  job.ts = take(packedBytes);
  return cursor > end ? cursor : end;
}
void *input_buffer(void) { return job.input; }
void fft_init(const double *steps);
void decoder_init(void) {
  double steps[24];
  for (int i = 0, len = 2; len <= 4096; len *= 2) {
    steps[i++] = cos(-TAU / len);
    steps[i++] = sin(-TAU / len);
  }
  fft_init(steps);
  for (int phase = 0; phase < 1024; phase++) {
    double row[64], sum = 0;
    for (int t = 0; t < 64; t++) {
      double d = t - 31 - phase / 1024.;
      double sinc = d == 0 ? .47 : sin(TAU * .235 * d) / (M_PI * d);
      double w = .42 + .5 * cos(M_PI * d / 32) + .08 * cos(TAU * d / 32);
      row[t] = sinc * w;
      sum += row[t];
    }
    float *dst = coefficients + phase * 64;
    for (int t = 0; t < 64; t++)
      dst[t] = (float)(row[t] / sum);
  }

  int reg = 2047;
  for (int i = 0; i < 3024; i++) {
    if (i >= 2592)
      pilot[i - 2592] = (1 - 2 * (reg & 1)) * 4. / 3;
    reg = (reg >> 1) | ((((reg >> 2) ^ reg) & 1) << 10);
  }
  int control[] = {2693, 2723, 2878, 2941, 2599, 2681,
                   2798, 2801, 2818, 2836, 2969, 2999};
  for (int i = 0; i < 12; i++)
    mask[control[i] - 2592] = 1;
  for (int p = 0; p < 4; p++) {
    int data[384], count = 0;
    for (int k = 0; k < 432; k++)
      if (k % 12 != 3 * p && !mask[k])
        data[count++] = k;
    for (int k = 0; k < 384; k++)
      channels[p][k] = data[permutation[k]];
  }
  energy = 0;
  for (int i = 0; i < 4096; i++) {
    double w = .5 - .5 * cos(TAU * i / 4096);
    window[i] = (float)(w / 128.0);
    energy += w * w;
  }
  initControl();
  initRs();
}
static int spectrum(const byte *iq, int n, double rate, double offset,
                    double mr, double mi) {
  memset(specPower, 0, sizeof specPower);
  int count = n / 4096 < 128 ? n / 4096 : 128;
  if (count < 1)
    return 0;
  int frames = count < SPEC_FRAMES ? count : SPEC_FRAMES;
  int denom = count > 1 ? count - 1 : 1;
  v128_t vmr = wasm_f32x4_splat((float)mr), vmi = wasm_f32x4_splat((float)mi);
  for (int f = 0; f < frames; f++) {
    int j0 = f * count / frames, j1 = (f + 1) * count / frames;
    int sliceCount = j1 - j0;
    memset(specSlice, 0, sizeof specSlice);
    for (int j = j0; j < j1; j++) {
      int start = j * (n - 4096) / denom;
      const byte *src = iq + 2 * start;
      for (int i = 0; i < 4096; i += 4) {
        v128_t u = wasm_u16x8_load8x8(src + 2 * i);
        v128_t lo = wasm_f32x4_convert_i32x4(wasm_u32x4_extend_low_u16x8(u));
        v128_t hi = wasm_f32x4_convert_i32x4(wasm_u32x4_extend_high_u16x8(u));
        v128_t w = wasm_v128_load(window + i);
        v128_t vr = wasm_f32x4_mul(
            wasm_f32x4_sub(wasm_i32x4_shuffle(lo, hi, 0, 2, 4, 6), vmr), w);
        v128_t vq = wasm_f32x4_mul(
            wasm_f32x4_sub(wasm_i32x4_shuffle(lo, hi, 1, 3, 5, 7), vmi), w);
        wasm_v128_store(specR + i, vr);
        wasm_v128_store(specQ + i, vq);
      }
      transform_f32(specR, specQ, 4096);
      for (int i = 0; i < 4096; i += 4) {
        v128_t vr = wasm_v128_load(specR + i), vq = wasm_v128_load(specQ + i);
        v128_t p = wasm_f32x4_add(wasm_f32x4_mul(vr, vr), wasm_f32x4_mul(vq, vq));
        wasm_v128_store(specSlice + i,
                        wasm_f32x4_add(wasm_v128_load(specSlice + i), p));
        wasm_v128_store(specPower + i,
                        wasm_f32x4_add(wasm_v128_load(specPower + i), p));
      }
    }
    double sliceNorm = sliceCount * energy * rate * 4.0;
    float *dst = spectrumFrames + f * SPEC_BINS;
    for (int b = 0; b < SPEC_BINS; b++) {
      int base = (b * 4 + 2048) & 4095;
      double sum = (double)specSlice[base] + specSlice[base + 1] +
                   specSlice[base + 2] + specSlice[base + 3];
      dst[b] = (float)(10 * log10(fmax(1e-20, sum / sliceNorm)));
    }
  }
  double norm = count * energy * rate;
  for (int i = 0; i < 4096; i++) {
    spectrumX[i] = (float)(((i - 2048) * rate / 4096 + offset) / 1000);
    spectrumY[i] = (float)(10 * log10(fmax(1e-20, specPower[(i + 2048) & 4095] /
                                                      norm)));
  }
  return frames;
}
#define TILE 16384
static float mixed[(TILE + 160) * 2];
static void mix(const byte *iq, int n, double mr, double mi, double offset,
                double rate, int keep, float *outIq) {
  double step = TAU * offset / rate, dc4 = cos(4 * step), ds4 = sin(4 * step),
         dc1 = cos(step), ds1 = sin(step), ratio = rate / RATE;
  v128_t vmr = wasm_f32x4_splat((float)mr), vmi = wasm_f32x4_splat((float)mi);
  v128_t vinv = wasm_f32x4_splat(1.0f / 128.0f);
  v128_t vdc4 = wasm_f32x4_splat((float)dc4),
         vds4 = wasm_f32x4_splat((float)ds4);
  int written = 0;
  memset(mixed, 0, 64 * sizeof(float));
  if (keep)
    memcpy(mixed + 64, tail, sizeof tail);
  for (int first = 0; first < n; first += TILE) {
    int count = n - first < TILE ? n - first : TILE;
    float *dest = mixed + 64 + 2 * keep;
    v128_t vc = wasm_f32x4_splat(1), vs = wasm_f32x4_splat(0);
    int i = 0;
    for (; i + 4 <= count; i += 4) {
      if (!(i & 1023)) {
        double phase = TAU * offset * (inputClock + first + i) / rate;
        double c0 = cos(phase), s0 = sin(phase);
        double c1 = c0 * dc1 - s0 * ds1, s1 = s0 * dc1 + c0 * ds1;
        double c2 = c1 * dc1 - s1 * ds1, s2 = s1 * dc1 + c1 * ds1;
        double c3 = c2 * dc1 - s2 * ds1, s3 = s2 * dc1 + c2 * ds1;
        vc = wasm_f32x4_make((float)c0, (float)c1, (float)c2, (float)c3);
        vs = wasm_f32x4_make((float)s0, (float)s1, (float)s2, (float)s3);
      }
      v128_t u = wasm_u16x8_load8x8(iq + 2 * (first + i));
      v128_t lo = wasm_f32x4_convert_i32x4(wasm_u32x4_extend_low_u16x8(u));
      v128_t hi = wasm_f32x4_convert_i32x4(wasm_u32x4_extend_high_u16x8(u));
      v128_t va = wasm_f32x4_mul(
          wasm_f32x4_sub(wasm_i32x4_shuffle(lo, hi, 0, 2, 4, 6), vmr), vinv);
      v128_t vb = wasm_f32x4_mul(
          wasm_f32x4_sub(wasm_i32x4_shuffle(lo, hi, 1, 3, 5, 7), vmi), vinv);
      v128_t vr =
          wasm_f32x4_sub(wasm_f32x4_mul(va, vc), wasm_f32x4_mul(vb, vs));
      v128_t vq =
          wasm_f32x4_add(wasm_f32x4_mul(va, vs), wasm_f32x4_mul(vb, vc));
      wasm_v128_store(dest + 2 * i, wasm_i32x4_shuffle(vr, vq, 0, 4, 1, 5));
      wasm_v128_store(dest + 2 * i + 4, wasm_i32x4_shuffle(vr, vq, 2, 6, 3, 7));
      v128_t nvc =
          wasm_f32x4_sub(wasm_f32x4_mul(vc, vdc4), wasm_f32x4_mul(vs, vds4));
      vs = wasm_f32x4_add(wasm_f32x4_mul(vs, vdc4), wasm_f32x4_mul(vc, vds4));
      vc = nvc;
    }
    for (; i < count; i++) {
      double phase = TAU * offset * (inputClock + first + i) / rate;
      double c = cos(phase), s = sin(phase);
      int k = 2 * (first + i);
      double a = (iq[k] - mr) / 128, b = (iq[k + 1] - mi) / 128;
      dest[2 * i] = (float)(a * c - b * s);
      dest[2 * i + 1] = (float)(a * s + b * c);
    }
    memset(dest + 2 * count, 0, 96 * sizeof(float));
    int length = first + count == n
                     ? job.samples - written
                     : (int)(ceil((inputClock + first + count - 32) / ratio) -
                             outputClock) -
                           written;
    fir(mixed, coefficients, outIq + 2 * written, ratio, outputClock + written,
        inputClock + first - keep, length);
    written += length;
    memmove(mixed + 64, dest + 2 * count - 128, sizeof tail);
    keep = 64;
  }
  memcpy(tail, mixed + 64, sizeof tail);
}
static int count_clipped(const byte *data, int bytes) {
  int i = 0, total = 0;
  v128_t z = wasm_i8x16_splat(0), f = wasm_i8x16_splat(-1),
         one = wasm_i8x16_splat(1);
  v128_t acc32 = wasm_i32x4_splat(0);
  while (i + 16 <= bytes) {
    v128_t acc8 = wasm_i8x16_splat(0);
    int chunk = bytes - i;
    if (chunk > 240 * 16)
      chunk = 240 * 16;
    int end = i + (chunk & ~15);
    for (; i < end; i += 16) {
      v128_t v = wasm_v128_load(data + i);
      v128_t m = wasm_v128_or(wasm_i8x16_eq(v, z), wasm_i8x16_eq(v, f));
      acc8 = wasm_i8x16_add(acc8, wasm_v128_and(m, one));
    }
    v128_t acc16 = wasm_u16x8_extadd_pairwise_u8x16(acc8);
    acc32 = wasm_i32x4_add(acc32, wasm_i32x4_extadd_pairwise_i16x8(acc16));
  }
  total = wasm_i32x4_extract_lane(acc32, 0) +
          wasm_i32x4_extract_lane(acc32, 1) +
          wasm_i32x4_extract_lane(acc32, 2) +
          wasm_i32x4_extract_lane(acc32, 3);
  for (; i < bytes; i++)
    total += data[i] == 0 || data[i] == 255;
  return total;
}
static void mean_iq(const byte *iq, int n, double *mr, double *mi) {
  int i = 0;
  int64_t sr = 0, si = 0;
  while (i + 8 <= n) {
    v128_t sum_lo = wasm_i16x8_splat(0), sum_hi = wasm_i16x8_splat(0);
    int chunk = n - i;
    if (chunk > 240 * 8)
      chunk = 240 * 8;
    int end = i + (chunk & ~7);
    for (; i < end; i += 8) {
      v128_t v = wasm_v128_load(iq + 2 * i);
      sum_lo = wasm_i16x8_add(sum_lo, wasm_u16x8_extend_low_u8x16(v));
      sum_hi = wasm_i16x8_add(sum_hi, wasm_u16x8_extend_high_u8x16(v));
    }
    v128_t a = wasm_u32x4_extend_low_u16x8(sum_lo);
    v128_t b = wasm_u32x4_extend_high_u16x8(sum_lo);
    v128_t c = wasm_u32x4_extend_low_u16x8(sum_hi);
    v128_t d = wasm_u32x4_extend_high_u16x8(sum_hi);
    v128_t s = wasm_i32x4_add(wasm_i32x4_add(a, b), wasm_i32x4_add(c, d));
    sr += (uint32_t)wasm_i32x4_extract_lane(s, 0) +
          (uint32_t)wasm_i32x4_extract_lane(s, 2);
    si += (uint32_t)wasm_i32x4_extract_lane(s, 1) +
          (uint32_t)wasm_i32x4_extract_lane(s, 3);
  }
  for (; i < n; i++) {
    sr += iq[2 * i];
    si += iq[2 * i + 1];
  }
  *mr = (double)sr / n;
  *mi = (double)si / n;
}
void frontend_reset(void) {
  inputClock = outputClock = origin = 0;
  carrierHistorySize = 0;
  memset(tail, 0, sizeof tail);
  memset(savedIQ, 0, sizeof savedIQ);
}
static void *front[] = {status, spectrumX, spectrumY, spectrumFrames};
void *frontend(int samples, double rate, double offset, int stream, int resume,
               int track) {
  if (!resume) {
    inputClock = outputClock = origin = 0;
    carrierHistorySize = 0;
  }
  int skip = resume ? 0 : (samples >= nearest(rate * .5) ? nearest(rate * .2) : 0),
      n = samples - skip;
  const byte *iq = job.input + 2 * skip;
  int clipped = count_clipped(job.input, samples * 2);
  double mr, mi;
  mean_iq(iq, n, &mr, &mi);
  int specFrames = spectrum(iq, n, rate, offset, mr, mi);
  double ratio = rate / RATE,
         end = stream ? ceil((inputClock + n - 32) / ratio) : floor(n / ratio);
  int prefix = resume ? 2560 : 0;
  job.track = track;
  job.samples = (int)(end - outputClock);
  mix(iq, n, mr, mi, offset, rate, resume ? 64 : 0, job.iq + 2 * prefix);
  job.samples += prefix;
  if (resume)
    memcpy(job.iq, savedIQ, sizeof savedIQ);
  if (stream)
    memcpy(savedIQ, job.iq + 2 * (job.samples - 2560), sizeof savedIQ);
  status[0] = 100. * clipped / (samples * 2);
  status[1] = end - job.samples - origin;
  status[2] = specFrames;
  origin = end - job.samples;
  inputClock += n;
  outputClock = end;
  return front;
}
void remember(int depth) {
  if (depth < 0) {
    carrierHistorySize = 0;
    return;
  }
  int want = 95 * depth + 384;
  if (want > HISTORY)
    want = HISTORY;
  int takeNew = job.symbols < want ? job.symbols : want;
  int keepOld = want - takeNew;
  if (keepOld > carrierHistorySize)
    keepOld = carrierHistorySize;
  if (keepOld > 0 && keepOld < carrierHistorySize) {
    memmove(carrierHistory,
            carrierHistory + (carrierHistorySize - keepOld) * 864,
            (size_t)keepOld * 864 * sizeof(int16_t));
  }
  const float *src = job.carriers + (job.symbols - takeNew) * 864;
  int16_t *dst = carrierHistory + keepOld * 864;
  int count = takeNew * 864;
  v128_t lo = wasm_f32x4_splat(-2.0f), hi = wasm_f32x4_splat(2.0f),
         scale = wasm_f32x4_splat(256.0f);
  int i = 0;
  for (; i + 8 <= count; i += 8) {
    v128_t a = wasm_f32x4_mul(
        wasm_f32x4_pmax(lo, wasm_f32x4_pmin(hi, wasm_v128_load(src + i))),
        scale);
    v128_t b = wasm_f32x4_mul(
        wasm_f32x4_pmax(lo, wasm_f32x4_pmin(hi, wasm_v128_load(src + i + 4))),
        scale);
    v128_t ia = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_nearest(a));
    v128_t ib = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_nearest(b));
    wasm_v128_store(dst + i, wasm_i16x8_narrow_i32x4(ia, ib));
  }
  for (; i < count; i++) {
    float v = fmaxf(-2.0f, fminf(2.0f, src[i]));
    dst[i] = (int16_t)lrintf(v * 256.0f);
  }
  carrierHistorySize = keepOld + takeNew;
}
