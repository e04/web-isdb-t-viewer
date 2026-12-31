#include "decoder.h"
#include <stdint.h>
#include <wasm_simd128.h>

typedef v128_t vec;
#define add wasm_f64x2_add
#define sub wasm_f64x2_sub
#define mul wasm_f64x2_mul
#define splat wasm_f64x2_splat
#define pair wasm_f64x2_make
#define load wasm_v128_load
#define store wasm_v128_store
#define lo(v) wasm_f64x2_extract_lane(v, 0)
#define hi(v) wasm_f64x2_extract_lane(v, 1)
#define swap(v) wasm_i64x2_shuffle(v, v, 1, 0)

// L1-cached local prefix tile: [corr_re, corr_im, ea, eb] per sample (16B).
static v128_t cpTile[1600];

static void fill_cp_tile(const float *iq, int base, int len) {
  const float *a = iq + 2 * base, *b = a + 2048;
  v128_t acc = wasm_f32x4_splat(0);
  v128_t sign = wasm_f32x4_make(1.0f, -1.0f, 1.0f, 1.0f);
  cpTile[0] = acc;
  int i = 0;
  for (; i + 2 <= len; i += 2) {
    v128_t va = wasm_v128_load(a + 2 * i);
    v128_t vb = wasm_v128_load(b + 2 * i);
    v128_t m1 = wasm_f32x4_mul(va, vb);
    v128_t m2 = wasm_f32x4_mul(va, wasm_i32x4_shuffle(vb, vb, 1, 0, 3, 2));
    v128_t ea = wasm_f32x4_mul(va, va);
    v128_t eb = wasm_f32x4_mul(vb, vb);
    v128_t c_even = wasm_i32x4_shuffle(m1, m2, 0, 4, 2, 6);
    v128_t c_odd = wasm_i32x4_shuffle(m1, m2, 1, 5, 3, 7);
    v128_t e_even = wasm_i32x4_shuffle(ea, eb, 0, 4, 2, 6);
    v128_t e_odd = wasm_i32x4_shuffle(ea, eb, 1, 5, 3, 7);
    v128_t u0 = wasm_i32x4_shuffle(c_even, e_even, 0, 1, 4, 5);
    v128_t v0 = wasm_f32x4_mul(wasm_i32x4_shuffle(c_odd, e_odd, 0, 1, 4, 5), sign);
    acc = wasm_f32x4_add(acc, wasm_f32x4_add(u0, v0));
    cpTile[i + 1] = acc;
    v128_t u1 = wasm_i32x4_shuffle(c_even, e_even, 2, 3, 6, 7);
    v128_t v1 = wasm_f32x4_mul(wasm_i32x4_shuffle(c_odd, e_odd, 2, 3, 6, 7), sign);
    acc = wasm_f32x4_add(acc, wasm_f32x4_add(u1, v1));
    cpTile[i + 2] = acc;
  }
  for (; i < len; i++) {
    float r0 = a[2 * i], q0 = a[2 * i + 1], r1 = b[2 * i], q1 = b[2 * i + 1];
    acc = wasm_f32x4_add(
        acc, wasm_f32x4_make(r0 * r1 + q0 * q1, r0 * q1 - q0 * r1,
                             r0 * r0 + q0 * q0, r1 * r1 + q1 * q1));
    cpTile[i + 1] = acc;
  }
}

void cp_fold_tiled(const float *iq, int startSample, int guard, int blocks,
                   int period, float *re, float *im) {
  v128_t eps = wasm_f32x4_splat(1e-15f), one = wasm_f32x4_splat(1.0f);
  for (int j = 0; j < blocks; j++) {
    fill_cp_tile(iq, startSample + j * period, period + guard);
    for (int t = 0; t < period; t += 4) {
      v128_t d0 = wasm_f32x4_sub(cpTile[t + guard + 0], cpTile[t + 0]);
      v128_t d1 = wasm_f32x4_sub(cpTile[t + guard + 1], cpTile[t + 1]);
      v128_t d2 = wasm_f32x4_sub(cpTile[t + guard + 2], cpTile[t + 2]);
      v128_t d3 = wasm_f32x4_sub(cpTile[t + guard + 3], cpTile[t + 3]);
      v128_t t0 = wasm_i32x4_shuffle(d0, d1, 0, 4, 1, 5);
      v128_t t1 = wasm_i32x4_shuffle(d2, d3, 0, 4, 1, 5);
      v128_t t2 = wasm_i32x4_shuffle(d0, d1, 2, 6, 3, 7);
      v128_t t3 = wasm_i32x4_shuffle(d2, d3, 2, 6, 3, 7);
      v128_t cre = wasm_i32x4_shuffle(t0, t1, 0, 1, 4, 5);
      v128_t cim = wasm_i32x4_shuffle(t0, t1, 2, 3, 6, 7);
      v128_t ea = wasm_i32x4_shuffle(t2, t3, 0, 1, 4, 5);
      v128_t eb = wasm_i32x4_shuffle(t2, t3, 2, 3, 6, 7);
      v128_t denom =
          wasm_f32x4_pmax(eps, wasm_f32x4_sqrt(wasm_f32x4_mul(ea, eb)));
      v128_t inv = wasm_f32x4_div(one, denom);
      wasm_v128_store(re + t,
                      wasm_f32x4_add(wasm_v128_load(re + t),
                                     wasm_f32x4_mul(cre, inv)));
      wasm_v128_store(im + t,
                      wasm_f32x4_add(wasm_v128_load(im + t),
                                     wasm_f32x4_mul(cim, inv)));
    }
  }
}

void cp_fold_notrack(const float *iq, int guard, int blocks, int period,
                     float *folded) {
  v128_t eps = wasm_f32x4_splat(1e-15f),
         invB = wasm_f32x4_splat(1.0f / (float)blocks);
  for (int j = 0; j < blocks; j++) {
    fill_cp_tile(iq, j * period, period + guard);
    for (int t = 0; t < period; t += 4) {
      v128_t d0 = wasm_f32x4_sub(cpTile[t + guard + 0], cpTile[t + 0]);
      v128_t d1 = wasm_f32x4_sub(cpTile[t + guard + 1], cpTile[t + 1]);
      v128_t d2 = wasm_f32x4_sub(cpTile[t + guard + 2], cpTile[t + 2]);
      v128_t d3 = wasm_f32x4_sub(cpTile[t + guard + 3], cpTile[t + 3]);
      v128_t t0 = wasm_i32x4_shuffle(d0, d1, 0, 4, 1, 5);
      v128_t t1 = wasm_i32x4_shuffle(d2, d3, 0, 4, 1, 5);
      v128_t t2 = wasm_i32x4_shuffle(d0, d1, 2, 6, 3, 7);
      v128_t t3 = wasm_i32x4_shuffle(d2, d3, 2, 6, 3, 7);
      v128_t cre = wasm_i32x4_shuffle(t0, t1, 0, 1, 4, 5);
      v128_t cim = wasm_i32x4_shuffle(t0, t1, 2, 3, 6, 7);
      v128_t ea = wasm_i32x4_shuffle(t2, t3, 0, 1, 4, 5);
      v128_t eb = wasm_i32x4_shuffle(t2, t3, 2, 3, 6, 7);
      v128_t denom =
          wasm_f32x4_pmax(eps, wasm_f32x4_sqrt(wasm_f32x4_mul(ea, eb)));
      v128_t mag = wasm_f32x4_sqrt(
          wasm_f32x4_add(wasm_f32x4_mul(cre, cre), wasm_f32x4_mul(cim, cim)));
      v128_t val = wasm_f32x4_mul(wasm_f32x4_div(mag, denom), invB);
      wasm_v128_store(folded + t,
                      wasm_f32x4_add(wasm_v128_load(folded + t), val));
    }
  }
}

void cp_cfo_sum(const float *iq, int size, int guard, double timing,
                double stride, double *sumRe, double *sumIm) {
  double sr = 0, si = 0;
  for (double pos = timing; nearest(pos) + guard <= size; pos += stride) {
    int start = nearest(pos);
    const float *a = iq + 2 * start, *b = a + 2048;
    v128_t vr = wasm_f32x4_splat(0), vi = wasm_f32x4_splat(0);
    for (int k = 0; k < guard; k += 2) {
      v128_t va = wasm_v128_load(a + 2 * k);
      v128_t vb = wasm_v128_load(b + 2 * k);
      vr = wasm_f32x4_add(vr, wasm_f32x4_mul(va, vb));
      vi = wasm_f32x4_add(
          vi, wasm_f32x4_mul(va, wasm_i32x4_shuffle(vb, vb, 1, 0, 3, 2)));
    }
    sr += (double)wasm_f32x4_extract_lane(vr, 0) +
          wasm_f32x4_extract_lane(vr, 1) + wasm_f32x4_extract_lane(vr, 2) +
          wasm_f32x4_extract_lane(vr, 3);
    si += (double)wasm_f32x4_extract_lane(vi, 0) -
          wasm_f32x4_extract_lane(vi, 1) + wasm_f32x4_extract_lane(vi, 2) -
          wasm_f32x4_extract_lane(vi, 3);
  }
  *sumRe = sr;
  *sumIm = si;
}

// Each FFT stage uses the same twiddle sequence for 1024 and 4096 points.
static uint16_t reverse[4096];
static double wr[4096], wi[4096];
static float wr_f[4096], wi_f[4096];
void fft_init(const double *steps) {
  for (int i = 0; i < 4096; i++)
    reverse[i] = (uint16_t)((reverse[i >> 1] >> 1) | ((i & 1) << 11));
  for (int h = 1; h < 4096; h *= 2, steps += 2) {
    double x = 1, y = 0;
    for (int j = 0; j < h; j++) {
      wr[h + j] = x;
      wi[h + j] = y;
      wr_f[h + j] = (float)x;
      wi_f[h + j] = (float)y;
      double next = x * steps[0] - y * steps[1];
      y = x * steps[1] + y * steps[0];
      x = next;
    }
  }
}

void transform(double *r, double *q, int n) {
  int bits = n == 1024 ? 2 : 0;
  for (int i = 0; i < n; i++) {
    int j = reverse[i] >> bits;
    if (i < j) {
      double x = r[i], y = q[i];
      r[i] = r[j];
      q[i] = q[j];
      r[j] = x;
      q[j] = y;
    }
  }
  for (int i = 0; i < n; i += 2) {
    double a = r[i], b = q[i];
    r[i] += r[i + 1];
    q[i] += q[i + 1];
    r[i + 1] = a - r[i + 1];
    q[i + 1] = b - q[i + 1];
  }
  for (int h = 2; h < n; h *= 2) {
    for (int start = 0; start < n; start += 2 * h) {
      for (int j = 0; j < h; j += 2) {
        int a = start + j, b = a + h;
        vec c = load(wr + h + j), s = load(wi + h + j), x = load(r + b),
            y = load(q + b);
        vec vr = sub(mul(x, c), mul(y, s)), vi = add(mul(x, s), mul(y, c));
        vec ar = load(r + a), ai = load(q + a);
        store(r + b, sub(ar, vr));
        store(q + b, sub(ai, vi));
        store(r + a, add(ar, vr));
        store(q + a, add(ai, vi));
      }
    }
  }
}

void transform_f32(float *r, float *q, int n) {
  int bits = n == 1024 ? 2 : 0;
  for (int i = 0; i < n; i++) {
    int j = reverse[i] >> bits;
    if (i < j) {
      float x = r[i], y = q[i];
      r[i] = r[j];
      q[i] = q[j];
      r[j] = x;
      q[j] = y;
    }
  }
  // Combined radix-4 first two stages (h=1 and h=2).
  for (int i = 0; i < n; i += 4) {
    float r0 = r[i], q0 = q[i], r1 = r[i + 1], q1 = q[i + 1];
    float r2 = r[i + 2], q2 = q[i + 2], r3 = r[i + 3], q3 = q[i + 3];
    float a0r = r0 + r1, a0q = q0 + q1, a1r = r0 - r1, a1q = q0 - q1;
    float b0r = r2 + r3, b0q = q2 + q3, b1r = r2 - r3, b1q = q2 - q3;
    // w = -i for b1: (b1r + i*b1q) * (-i) = b1q - i*b1r
    r[i] = a0r + b0r;
    q[i] = a0q + b0q;
    r[i + 2] = a0r - b0r;
    q[i + 2] = a0q - b0q;
    r[i + 1] = a1r + b1q;
    q[i + 1] = a1q - b1r;
    r[i + 3] = a1r - b1q;
    q[i + 3] = a1q + b1r;
  }
  for (int h = 4; h < n; h *= 2) {
    const float *cr = wr_f + h, *ci = wi_f + h;
    for (int start = 0; start < n; start += 2 * h) {
      for (int j = 0; j < h; j += 4) {
        int a = start + j, b = a + h;
        v128_t c = wasm_v128_load(cr + j), s = wasm_v128_load(ci + j);
        v128_t x = wasm_v128_load(r + b), y = wasm_v128_load(q + b);
        v128_t vr =
            wasm_f32x4_sub(wasm_f32x4_mul(x, c), wasm_f32x4_mul(y, s));
        v128_t vi =
            wasm_f32x4_add(wasm_f32x4_mul(x, s), wasm_f32x4_mul(y, c));
        v128_t ar = wasm_v128_load(r + a), ai = wasm_v128_load(q + a);
        wasm_v128_store(r + b, wasm_f32x4_sub(ar, vr));
        wasm_v128_store(q + b, wasm_f32x4_sub(ai, vi));
        wasm_v128_store(r + a, wasm_f32x4_add(ar, vr));
        wasm_v128_store(q + a, wasm_f32x4_add(ai, vi));
      }
    }
  }
}

static void shift_f32(float *r, float *q, int count, double c0, double s0,
                      double dc1, double ds1) {
  double c1 = c0 * dc1 - s0 * ds1, s1 = s0 * dc1 + c0 * ds1;
  double c2 = c1 * dc1 - s1 * ds1, s2 = s1 * dc1 + c1 * ds1;
  double c3 = c2 * dc1 - s2 * ds1, s3 = s2 * dc1 + c2 * ds1;
  double dc2 = dc1 * dc1 - ds1 * ds1, ds2 = 2 * dc1 * ds1;
  double dc4 = dc2 * dc2 - ds2 * ds2, ds4 = 2 * dc2 * ds2;
  v128_t vc = wasm_f32x4_make((float)c0, (float)c1, (float)c2, (float)c3);
  v128_t vs = wasm_f32x4_make((float)s0, (float)s1, (float)s2, (float)s3);
  v128_t vdc = wasm_f32x4_splat((float)dc4), vds = wasm_f32x4_splat((float)ds4);
  for (int i = 0; i < count; i += 4) {
    v128_t xr = wasm_v128_load(r + i), xq = wasm_v128_load(q + i);
    wasm_v128_store(
        r + i, wasm_f32x4_sub(wasm_f32x4_mul(xr, vc), wasm_f32x4_mul(xq, vs)));
    wasm_v128_store(
        q + i, wasm_f32x4_add(wasm_f32x4_mul(xr, vs), wasm_f32x4_mul(xq, vc)));
    v128_t nc = wasm_f32x4_sub(wasm_f32x4_mul(vc, vdc), wasm_f32x4_mul(vs, vds));
    vs = wasm_f32x4_add(wasm_f32x4_mul(vs, vdc), wasm_f32x4_mul(vc, vds));
    vc = nc;
  }
}

void ofdm_symbol_f32(const float *iq, int start, double c0, double s0,
                     double dc1, double ds1, double fraction, float *r,
                     float *q) {
  const float *src = iq + 2 * start;
  double c1 = c0 * dc1 - s0 * ds1, s1 = s0 * dc1 + c0 * ds1;
  double c2 = c1 * dc1 - s1 * ds1, s2 = s1 * dc1 + c1 * ds1;
  double c3 = c2 * dc1 - s2 * ds1, s3 = s2 * dc1 + c2 * ds1;
  double dc2 = dc1 * dc1 - ds1 * ds1, ds2 = 2 * dc1 * ds1;
  double dc4 = dc2 * dc2 - ds2 * ds2, ds4 = 2 * dc2 * ds2;
  v128_t vc = wasm_f32x4_make((float)c0, (float)c1, (float)c2, (float)c3);
  v128_t vs = wasm_f32x4_make((float)s0, (float)s1, (float)s2, (float)s3);
  v128_t vdc = wasm_f32x4_splat((float)dc4), vds = wasm_f32x4_splat((float)ds4);
  for (int i = 0; i < 1024; i += 4) {
    v128_t p0 = wasm_v128_load(src + 2 * i);
    v128_t p1 = wasm_v128_load(src + 2 * i + 4);
    v128_t xr = wasm_i32x4_shuffle(p0, p1, 0, 2, 4, 6);
    v128_t xq = wasm_i32x4_shuffle(p0, p1, 1, 3, 5, 7);
    wasm_v128_store(
        r + i, wasm_f32x4_sub(wasm_f32x4_mul(xr, vc), wasm_f32x4_mul(xq, vs)));
    wasm_v128_store(
        q + i, wasm_f32x4_add(wasm_f32x4_mul(xr, vs), wasm_f32x4_mul(xq, vc)));
    v128_t nc = wasm_f32x4_sub(wasm_f32x4_mul(vc, vdc), wasm_f32x4_mul(vs, vds));
    vs = wasm_f32x4_add(wasm_f32x4_mul(vs, vdc), wasm_f32x4_mul(vc, vds));
    vc = nc;
  }
  transform_f32(r, q, 1024);
  if (fraction != 0) {
    double step = 2 * M_PI * fraction / 1024;
    double x = cos(step), y = sin(step);
    shift_f32(r, q, 512, 1, 0, x, y);
    shift_f32(r + 512, q + 512, 512, cos(-512 * step), sin(-512 * step), x, y);
  }
}

static inline vec rotate(vec z, double c, double s) {
  return add(mul(z, splat(c)), mul(swap(z), pair(-s, s)));
}

void equalize_symbol(const float *r, const float *q, int j, int phase,
                     const float *filtered, const double *pilot,
                     const uint8_t *control, int stride, float *carriers,
                     float *rawOut, float *points, double *energyAcc,
                     int *rawCount, int *count, int *pointCount,
                     double *errorAcc) {
  int start = 3 * ((phase + j) & 3);
  float amp[36], ux[36], uy[36], sorted[36];
  for (int p = 0; p < 36; p++) {
    int k = start + p * 12;
    float x = filtered ? filtered[2 * p] : r[k] / (float)pilot[k];
    float y = filtered ? filtered[2 * p + 1] : q[k] / (float)pilot[k];
    float a = amp[p] = sqrtf(x * x + y * y);
    if (a > 0.0f) {
      float inv = 1.0f / a;
      ux[p] = x * inv;
      uy[p] = -y * inv;
    } else {
      ux[p] = 1.0f;
      uy[p] = 0.0f;
    }
    int t = p;
    while (t && sorted[t - 1] > a) {
      sorted[t] = sorted[t - 1];
      --t;
    }
    sorted[t] = a;
  }
  float threshold = sorted[18] * 0.15f;
  float energy = 0.0f, error = 0.0f;
  int rc = *rawCount, cnt = *count, pc = *pointCount;
  float *dstCarriers = carriers ? carriers + 2 * j * 432 : NULL;
  float pr = 1.0f, pi = 0.0f, dc = 1.0f, ds = 0.0f;
  const float inv12 = 1.0f / 12.0f;
  const float sqrtHalf = (float)M_SQRT1_2;
  for (int k = 0; k < 432; k++) {
    int index = j * 432 + k;
    float vr = r[k], vi = q[k];
    energy += vr * vr + vi * vi;
    if (index % stride == 0) {
      rawOut[2 * rc] = vr;
      rawOut[2 * rc + 1] = vi;
      rc++;
    }
    int p = k < start ? 0 : (k - start) / 12;
    if (p > 34)
      p = 34;
    float f = (k - start) * inv12 - p;
    float amplitude = amp[p] * (1.0f - f) + amp[p + 1] * f;
    if (k == 0 || k == start + 12 * p) {
      // Phase step = (angle[p+1] - angle[p]) / 12, where
      // conj(u[p]) * u[p+1] = (ux[p], -uy[p]) * (ux[p+1], uy[p+1])
      // has angle -(angle[p+1] - angle[p]), so angle delta is atan2(-im, re).
      float dr = ux[p] * ux[p + 1] + uy[p] * uy[p + 1];
      float di = ux[p] * uy[p + 1] - uy[p] * ux[p + 1];
      float step = atan2f(di, dr) * inv12;
      float s2 = step * step;
      dc = 1.0f + s2 * (-0.5f + s2 * (1.0f / 24.0f - s2 * (1.0f / 720.0f)));
      ds = step * (1.0f + s2 * (-1.0f / 6.0f +
                                s2 * (1.0f / 120.0f - s2 * (1.0f / 5040.0f))));
      if (k == start + 12 * p) {
        pr = ux[p];
        pi = uy[p];
      } else {
        // Extrapolate backward from pilot 0 by (start - 0) steps.
        float back = -start * step;
        float b2 = back * back;
        float bc =
            1.0f + b2 * (-0.5f + b2 * (1.0f / 24.0f - b2 * (1.0f / 720.0f)));
        float bs =
            back * (1.0f + b2 * (-1.0f / 6.0f +
                                 b2 * (1.0f / 120.0f - b2 * (1.0f / 5040.0f))));
        pr = ux[0] * bc - uy[0] * bs;
        pi = ux[0] * bs + uy[0] * bc;
      }
    }
    float zr = vr * pr - vi * pi;
    float zi = vr * pi + vi * pr;
    float npr = pr * dc - pi * ds;
    pi = pr * ds + pi * dc;
    pr = npr;
    if (dstCarriers) {
      float h = fmaxf(1e-12f, amplitude);
      float scale = filtered ? h : 1.0f / h;
      dstCarriers[2 * k] = zr * scale;
      dstCarriers[2 * k + 1] = zi * scale;
    }
    if (k <= start || k >= start + 420 || (k - start) % 12 == 0 || control[k] ||
        amplitude <= threshold || amplitude < 1e-15f)
      continue;
    float invA = 1.0f / amplitude;
    float px = zr * invA, py = zi * invA;
    float dx = fabsf(px) - sqrtHalf, dy = fabsf(py) - sqrtHalf;
    error += dx * dx + dy * dy;
    if (cnt % stride == 0) {
      points[2 * pc] = px;
      points[2 * pc + 1] = py;
      pc++;
    }
    cnt++;
  }
  *energyAcc += energy;
  *errorAcc += error;
  *rawCount = rc;
  *count = cnt;
  *pointCount = pc;
}
