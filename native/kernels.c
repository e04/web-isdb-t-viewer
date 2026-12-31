// Freestanding Emscripten module. All buffers are owned by the calling Worker.
#include <stdint.h>
#include <string.h>
#include <wasm_simd128.h>

// Samples are interleaved float IQ. Process 2 taps per f32x4 vector (32 steps
// instead of 64) across 4 output samples simultaneously to hide latency.
void fir(const float *iq, const float *table, float *output, double ratio,
         double first, double origin, int count) {
  int i = 0;
  for (; i + 4 <= count; i += 4) {
    const float *x0, *x1, *x2, *x3;
    const float *h0, *h1, *h2, *h3;
    {
      double pos = (first + i) * ratio - origin;
      int base = (int)pos;
      int phase = (int)((pos - base) * 1024);
      x0 = iq + 2 * (base + 1);
      h0 = table + 64 * phase;
    }
    {
      double pos = (first + i + 1) * ratio - origin;
      int base = (int)pos;
      int phase = (int)((pos - base) * 1024);
      x1 = iq + 2 * (base + 1);
      h1 = table + 64 * phase;
    }
    {
      double pos = (first + i + 2) * ratio - origin;
      int base = (int)pos;
      int phase = (int)((pos - base) * 1024);
      x2 = iq + 2 * (base + 1);
      h2 = table + 64 * phase;
    }
    {
      double pos = (first + i + 3) * ratio - origin;
      int base = (int)pos;
      int phase = (int)((pos - base) * 1024);
      x3 = iq + 2 * (base + 1);
      h3 = table + 64 * phase;
    }
    v128_t a0 = wasm_f32x4_splat(0), a1 = wasm_f32x4_splat(0),
           a2 = wasm_f32x4_splat(0), a3 = wasm_f32x4_splat(0);
    for (int t = 0; t < 64; t += 4) {
      v128_t c0 = wasm_v128_load(h0 + t);
      v128_t c1 = wasm_v128_load(h1 + t);
      v128_t c2 = wasm_v128_load(h2 + t);
      v128_t c3 = wasm_v128_load(h3 + t);
      a0 = wasm_f32x4_add(
          a0, wasm_f32x4_mul(wasm_v128_load(x0 + 2 * t),
                             wasm_i32x4_shuffle(c0, c0, 0, 0, 1, 1)));
      a1 = wasm_f32x4_add(
          a1, wasm_f32x4_mul(wasm_v128_load(x1 + 2 * t),
                             wasm_i32x4_shuffle(c1, c1, 0, 0, 1, 1)));
      a2 = wasm_f32x4_add(
          a2, wasm_f32x4_mul(wasm_v128_load(x2 + 2 * t),
                             wasm_i32x4_shuffle(c2, c2, 0, 0, 1, 1)));
      a3 = wasm_f32x4_add(
          a3, wasm_f32x4_mul(wasm_v128_load(x3 + 2 * t),
                             wasm_i32x4_shuffle(c3, c3, 0, 0, 1, 1)));
      a0 = wasm_f32x4_add(
          a0, wasm_f32x4_mul(wasm_v128_load(x0 + 2 * t + 4),
                             wasm_i32x4_shuffle(c0, c0, 2, 2, 3, 3)));
      a1 = wasm_f32x4_add(
          a1, wasm_f32x4_mul(wasm_v128_load(x1 + 2 * t + 4),
                             wasm_i32x4_shuffle(c1, c1, 2, 2, 3, 3)));
      a2 = wasm_f32x4_add(
          a2, wasm_f32x4_mul(wasm_v128_load(x2 + 2 * t + 4),
                             wasm_i32x4_shuffle(c2, c2, 2, 2, 3, 3)));
      a3 = wasm_f32x4_add(
          a3, wasm_f32x4_mul(wasm_v128_load(x3 + 2 * t + 4),
                             wasm_i32x4_shuffle(c3, c3, 2, 2, 3, 3)));
    }
    // Fold [r_even, q_even, r_odd, q_odd] -> [r, q] and store 2 pairs at once.
    v128_t p01 = wasm_f32x4_add(wasm_i32x4_shuffle(a0, a1, 0, 1, 4, 5),
                                wasm_i32x4_shuffle(a0, a1, 2, 3, 6, 7));
    v128_t p23 = wasm_f32x4_add(wasm_i32x4_shuffle(a2, a3, 0, 1, 4, 5),
                                wasm_i32x4_shuffle(a2, a3, 2, 3, 6, 7));
    wasm_v128_store(output + 2 * i, p01);
    wasm_v128_store(output + 2 * i + 4, p23);
  }
  for (; i < count; i++) {
    double pos = (first + i) * ratio - origin;
    int base = (int)pos;
    int phase = (int)((pos - base) * 1024);
    const float *x = iq + 2 * (base + 1), *h = table + 64 * phase;
    v128_t acc = wasm_f32x4_splat(0);
    for (int t = 0; t < 64; t += 4) {
      v128_t c = wasm_v128_load(h + t);
      acc = wasm_f32x4_add(
          acc, wasm_f32x4_mul(wasm_v128_load(x + 2 * t),
                              wasm_i32x4_shuffle(c, c, 0, 0, 1, 1)));
      acc = wasm_f32x4_add(
          acc, wasm_f32x4_mul(wasm_v128_load(x + 2 * t + 4),
                              wasm_i32x4_shuffle(c, c, 2, 2, 3, 3)));
    }
    output[2 * i] =
        wasm_f32x4_extract_lane(acc, 0) + wasm_f32x4_extract_lane(acc, 2);
    output[2 * i + 1] =
        wasm_f32x4_extract_lane(acc, 1) + wasm_f32x4_extract_lane(acc, 3);
  }
}

#define TB_WIN 1024
#define TB_BUF 2048
#define TB_MASK (TB_BUF - 1)
static uint64_t decBuf[TB_BUF];

static int best_state_i16(const v128_t m[8]) {
  int16_t vals[64];
  for (int i = 0; i < 8; i++)
    wasm_v128_store(vals + i * 8, m[i]);
  int best = 0;
  for (int i = 1; i < 64; i++)
    if (vals[i] > vals[best])
      best = i;
  return best;
}

// 64-state K=7 Viterbi in i16x8 SIMD with 16 KiB L1-cached sliding-window
// traceback, emitting MSB-first packed bytes directly into bits[].
int trellis(const int16_t *soft, int length, const uint8_t *pattern, int period,
            int phase, int steps, uint8_t *bits) {
  // Generator parities for (k << 1) & 0x4f (k & 0x27) and (k << 1) & 0x6d (k & 0x36).
  // sA is identical across all 4 groups; sB[2..3] == -sB[0..1].
  static const int16_t sA[8] = {1, -1, -1, 1, -1, 1, 1, -1};
  static const int16_t sB[8] = {1, 1, -1, -1, -1, -1, 1, 1};
  v128_t vSA = wasm_v128_load(sA), vSB = wasm_v128_load(sB);

  v128_t m[8];
  for (int i = 0; i < 8; i++)
    m[i] = wasm_i16x8_splat(0);

  int input = 0, used = 0, emitted = 0;
  int pIdx = phase % period;
  for (int t = 0; t < steps; t++) {
    int takeA = pattern[pIdx];
    if (++pIdx == period)
      pIdx = 0;
    int takeB = pattern[pIdx];
    if (++pIdx == period)
      pIdx = 0;
    if (input + takeA + takeB > length)
      break;
    int16_t a = takeA ? soft[input++] : 0;
    int16_t b = takeB ? soft[input++] : 0;
    v128_t bmA = wasm_i16x8_mul(vSA, wasm_i16x8_splat(a));
    v128_t bmB = wasm_i16x8_mul(vSB, wasm_i16x8_splat(b));
    v128_t bm01 = wasm_i16x8_add(bmA, bmB);
    v128_t bm23 = wasm_i16x8_sub(bmA, bmB);

    v128_t n[8];
    uint64_t dec = 0;

#define BUTTERFLY(G, BM)                                                       \
  do {                                                                         \
    v128_t oLo = m[(G)], oHi = m[(G) + 4];                                     \
    v128_t m0e = wasm_i16x8_add(oLo, (BM)), m1e = wasm_i16x8_sub(oHi, (BM));   \
    v128_t ce = wasm_i16x8_gt(m1e, m0e), be = wasm_i16x8_max(m0e, m1e);        \
    v128_t m0o = wasm_i16x8_sub(oLo, (BM)), m1o = wasm_i16x8_add(oHi, (BM));   \
    v128_t co = wasm_i16x8_gt(m1o, m0o), bo = wasm_i16x8_max(m0o, m1o);        \
    n[2 * (G)] = wasm_i16x8_shuffle(be, bo, 0, 8, 1, 9, 2, 10, 3, 11);         \
    n[2 * (G) + 1] = wasm_i16x8_shuffle(be, bo, 4, 12, 5, 13, 6, 14, 7, 15);   \
    v128_t clo = wasm_i16x8_shuffle(ce, co, 0, 8, 1, 9, 2, 10, 3, 11);         \
    v128_t chi = wasm_i16x8_shuffle(ce, co, 4, 12, 5, 13, 6, 14, 7, 15);       \
    uint64_t m16 =                                                             \
        (uint16_t)wasm_i8x16_bitmask(wasm_i8x16_narrow_i16x8(clo, chi));       \
    dec |= m16 << (16 * (G));                                                  \
  } while (0)

    BUTTERFLY(0, bm01);
    BUTTERFLY(1, bm01);
    BUTTERFLY(2, bm23);
    BUTTERFLY(3, bm23);
#undef BUTTERFLY

    decBuf[t & TB_MASK] = dec;

    if (!(t & 15)) {
      v128_t ref = wasm_i16x8_splat(wasm_i16x8_extract_lane(n[0], 0));
      for (int i = 0; i < 8; i++)
        m[i] = wasm_i16x8_sub(n[i], ref);
    } else {
      for (int i = 0; i < 8; i++)
        m[i] = n[i];
    }

    used++;
    if (used >= TB_BUF && !(used & (TB_WIN - 1))) {
      int s = best_state_i16(m);
      int outEnd = used - TB_WIN;
      for (int k = used - 1; k >= outEnd; k--)
        s = (s >> 1) | (((int)(decBuf[k & TB_MASK] >> s) & 1) << 5);
      for (int byteIdx = (outEnd >> 3) - 1; byteIdx >= (emitted >> 3);
           byteIdx--) {
        uint8_t byteVal = 0;
        int base = byteIdx << 3;
        for (int bit = 0; bit < 8; bit++) {
          int k = base + 7 - bit;
          byteVal |= (uint8_t)((s & 1) << bit);
          s = (s >> 1) | (((int)(decBuf[k & TB_MASK] >> s) & 1) << 5);
        }
        bits[byteIdx] = byteVal;
      }
      emitted = outEnd;
    }
  }

  if (used > emitted) {
    int s = best_state_i16(m);
    int k = used - 1;
    int tailBits = used & 7;
    if (tailBits) {
      uint8_t byteVal = 0;
      for (int b = tailBits - 1; b >= 0; b--) {
        byteVal |= (uint8_t)((s & 1) << (7 - b));
        s = (s >> 1) | (((int)(decBuf[k & TB_MASK] >> s) & 1) << 5);
        k--;
      }
      bits[used >> 3] = byteVal;
    }
    for (int byteIdx = (k + 1) / 8 - 1; byteIdx >= (emitted >> 3); byteIdx--) {
      uint8_t byteVal = 0;
      int base = byteIdx << 3;
      for (int bit = 0; bit < 8; bit++) {
        int idx = base + 7 - bit;
        byteVal |= (uint8_t)((s & 1) << bit);
        s = (s >> 1) | (((int)(decBuf[idx & TB_MASK] >> s) & 1) << 5);
      }
      bits[byteIdx] = byteVal;
    }
  }
  return used;
}
