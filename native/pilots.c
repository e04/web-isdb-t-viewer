#include "decoder.h"

static float searchR[100][612], searchQ[100][612];
static int searchSym[100];
enum { MAX_LAG = 24, RING_SIZE = 2 * MAX_LAG + 1 };
static float ringR[RING_SIZE][432], ringQ[RING_SIZE][432];
static float ringEst[RING_SIZE][72];
static double ringPwr[RING_SIZE];

static void extract_bins(const float *symR, const float *symQ, int first,
                         int count, float *dstR, float *dstQ) {
  int part1 = 1024 - first;
  if (part1 >= count) {
    memcpy(dstR, symR + first, count * sizeof(float));
    memcpy(dstQ, symQ + first, count * sizeof(float));
  } else {
    memcpy(dstR, symR + first, part1 * sizeof(float));
    memcpy(dstR + part1, symR, (count - part1) * sizeof(float));
    memcpy(dstQ, symQ + first, part1 * sizeof(float));
    memcpy(dstQ + part1, symQ, (count - part1) * sizeof(float));
  }
}

static void search(int low, int high, int expected, int n,
                   const float *pilotSign) {
  for (int offset = low; offset <= high; offset++) {
    int base = offset + 90;
    for (int phase = 0; phase < 4; phase++) {
      if (expected >= 0 && expected != phase)
        continue;
      double score = 0;
      for (int sample = 0; sample < n; sample++) {
        int j = searchSym[sample];
        const float *r = searchR[sample] + base, *q = searchQ[sample] + base;
        double cr = 0, ci = 0, ea = 0, eb = 0;
        for (int k = 3 * ((phase + j) & 3); k + 12 < 432; k += 12) {
          float ra = r[k], qa = q[k], rb = r[k + 12], qb = q[k + 12];
          float sign = pilotSign[k];
          cr += sign * (rb * ra + qb * qa);
          ci += sign * (qb * ra - rb * qa);
          ea += ra * ra + qa * qa;
          eb += rb * rb + qb * qb;
        }
        score += sqrt(cr * cr + ci * ci) / fmax(1e-15, sqrt(ea * eb));
      }
      score /= n;
      if (score > job.quality.score)
        job.quality = (Quality){score, offset, phase};
    }
  }
}

static void smooth_symbol(int j, float *f, double *powerAcc) {
  int slotJ = j % RING_SIZE;
  const float *ej = ringEst[slotJ];
  double pj = ringPwr[slotJ];
  memcpy(f, ej, 72 * sizeof(float));
  double weight = 1;
  // Strong pilots need little averaging. For noisy pilots, extend each
  // side independently while the phase-aligned channel stays coherent.
  int limit = job.quality.score > .94 ? 8 : MAX_LAG;
  for (int direction = -1; direction <= 1; direction += 2) {
    double near = 0;
    for (int lag = 4; lag <= limit; lag += 4) {
      int h = j + direction * lag;
      if (h < 0 || h >= job.symbols)
        break;
      int slotH = h % RING_SIZE;
      double ph = ringPwr[slotH];
      if (ph > 2 * pj || ph < .5 * pj)
        break;
      const float *eh = ringEst[slotH];
      v128_t vre = wasm_f32x4_splat(0), vim = wasm_f32x4_splat(0);
      for (int p = 0; p < 72; p += 4) {
        v128_t a = wasm_v128_load(ej + p), b = wasm_v128_load(eh + p);
        vre = wasm_f32x4_add(vre, wasm_f32x4_mul(a, b));
        vim = wasm_f32x4_add(
            vim, wasm_f32x4_mul(a, wasm_i32x4_shuffle(b, b, 1, 0, 3, 2)));
      }
      double re = (double)wasm_f32x4_extract_lane(vre, 0) +
                  wasm_f32x4_extract_lane(vre, 1) +
                  wasm_f32x4_extract_lane(vre, 2) +
                  wasm_f32x4_extract_lane(vre, 3);
      // y * eb_r - x * eb_i = -(x * eb_i - y * eb_r) -> lane1 - lane0 + lane3 - lane2
      double im = (double)wasm_f32x4_extract_lane(vim, 1) -
                  wasm_f32x4_extract_lane(vim, 0) +
                  wasm_f32x4_extract_lane(vim, 3) -
                  wasm_f32x4_extract_lane(vim, 2);
      double length = sqrt(re * re + im * im),
             coherence = length / fmax(1e-24, sqrt(pj * ph));
      // Compare against the nearest same-carrier pilots on this side.
      // Stop at a channel change instead of averaging across a fade.
      if (lag == 4)
        near = coherence;
      if (coherence < .45 || (lag > 8 && (coherence < .60 || coherence < near - .08)))
        break;
      double w = coherence * (lag == 4 ? 1 : .6);
      weight += w;
      float fr = (float)(re * w / length), fi = (float)(im * w / length);
      v128_t vfr = wasm_f32x4_splat(fr), vfi = wasm_f32x4_make(-fi, fi, -fi, fi);
      for (int p = 0; p < 72; p += 4) {
        v128_t b = wasm_v128_load(eh + p);
        v128_t bs = wasm_i32x4_shuffle(b, b, 1, 0, 3, 2);
        v128_t prod = wasm_f32x4_add(wasm_f32x4_mul(b, vfr),
                                     wasm_f32x4_mul(bs, vfi));
        wasm_v128_store(f + p, wasm_f32x4_add(wasm_v128_load(f + p), prod));
      }
    }
  }
  float invW = (float)(1.0 / weight);
  v128_t vinv = wasm_f32x4_splat(invW), vp = wasm_f32x4_splat(0);
  for (int p = 0; p < 72; p += 4) {
    v128_t v = wasm_f32x4_mul(wasm_v128_load(f + p), vinv);
    wasm_v128_store(f + p, v);
    vp = wasm_f32x4_add(vp, wasm_f32x4_mul(v, v));
  }
  *powerAcc += (double)wasm_f32x4_extract_lane(vp, 0) +
               wasm_f32x4_extract_lane(vp, 1) +
               wasm_f32x4_extract_lane(vp, 2) +
               wasm_f32x4_extract_lane(vp, 3);
}

void *equalize(int offset, int phase, int decode) {
  Quality *m = &job.quality;
  m->score = -1;
  Sync s = job.sync;
  double step = -TAU * s.cfo / RATE, dc = cos(step), ds = sin(step);
  double symStride = (1024 + s.guard) * (1 + s.ppm * 1e-6);
  double basePos = s.timing + s.guard - 8;

  float symR[1024], symQ[1024];
  float pilotSign[432];
  for (int k = 0; k + 12 < 432; k++)
    pilotSign[k] = pilot[k] * pilot[k + 12] > 0 ? 1.0f : -1.0f;

  int n = job.symbols < 100 ? job.symbols : 100;
  for (int sample = 0; sample < n; sample++) {
    int j = job.track ? sample * job.symbols / n : sample;
    searchSym[sample] = j;
    double pos = basePos + j * symStride;
    int start = nearest(pos);
    double ph = -TAU * s.cfo * start / RATE;
    ofdm_symbol_f32(job.iq, start, cos(ph), sin(ph), dc, ds, pos - start, symR,
                    symQ);
    extract_bins(symR, symQ, 718, 612, searchR[sample], searchQ[sample]);
  }
  if (phase >= 0 && offset >= -90 && offset <= 90) {
    search(offset, offset, phase, n, pilotSign);
    if (m->score < .48)
      search(offset == -90 ? -90 : offset - 1, offset == 90 ? 90 : offset + 1,
             -1, n, pilotSign);
  }
  if (m->score < .48)
    search(-90, 90, -1, n, pilotSign);

  int eqOffset = (int)m->offset, eqPhase = (int)m->phase;
  int firstBin = (808 + eqOffset) & 1023;
  int plotStride = (job.symbols * 432 + 39999) / 40000;
  double energy = 0, error = 0, totalPower = 0;
  int rawCount = 0, count = 0, pointCount = 0;
  float *carriers = decode ? job.carriers : NULL;

  if (!job.track) {
    float binR[432], binQ[432];
    for (int j = 0; j < job.symbols; j++) {
      double pos = basePos + j * symStride;
      int start = nearest(pos);
      double ph = -TAU * s.cfo * start / RATE;
      ofdm_symbol_f32(job.iq, start, cos(ph), sin(ph), dc, ds, pos - start,
                      symR, symQ);
      extract_bins(symR, symQ, firstBin, 432, binR, binQ);
      equalize_symbol(binR, binQ, j, eqPhase, NULL, pilot, mask, plotStride,
                      carriers, job.normalized, job.points, &energy, &rawCount,
                      &count, &pointCount, &error);
    }
  } else {
    float filt[72];
    for (int j = 0; j < job.symbols + MAX_LAG; j++) {
      if (j < job.symbols) {
        int slot = j % RING_SIZE;
        double pos = basePos + j * symStride;
        int start = nearest(pos);
        double ph = -TAU * s.cfo * start / RATE;
        ofdm_symbol_f32(job.iq, start, cos(ph), sin(ph), dc, ds, pos - start,
                        symR, symQ);
        extract_bins(symR, symQ, firstBin, 432, ringR[slot], ringQ[slot]);
        float *e = ringEst[slot];
        double pwr = 0;
        int pStart = 3 * ((eqPhase + j) & 3);
        for (int p = 0; p < 36; p++) {
          int k = pStart + 12 * p;
          double invP = 1.0 / pilot[k];
          double x = ringR[slot][k] * invP, y = ringQ[slot][k] * invP;
          e[2 * p] = (float)x;
          e[2 * p + 1] = (float)y;
          pwr += x * x + y * y;
        }
        ringPwr[slot] = pwr;
      }
      int sIdx = j - MAX_LAG;
      if (sIdx >= 0 && sIdx < job.symbols) {
        smooth_symbol(sIdx, filt, &totalPower);
        int slot = sIdx % RING_SIZE;
        equalize_symbol(ringR[slot], ringQ[slot], sIdx, eqPhase, filt, pilot,
                        mask, plotStride, carriers, job.normalized, job.points,
                        &energy, &rawCount, &count, &pointCount, &error);
      }
    }
    if (carriers && job.symbols > 0) {
      double meanPower = fmax(1e-24, totalPower / (job.symbols * 36));
      v128_t vinv = wasm_f32x4_splat((float)(1.0 / meanPower));
      int total = job.symbols * 864;
      for (int i = 0; i < total; i += 4)
        wasm_v128_store(carriers + i,
                        wasm_f32x4_mul(wasm_v128_load(carriers + i), vinv));
    }
  }

  double scale = sqrt(energy / (job.symbols * 432));
  m->rawCount = rawCount;
  m->count = count;
  m->pointCount = pointCount;
  m->evm = m->count ? sqrt(error / m->count) : 0;
  float invScale = (float)(1.0 / (scale ? scale : 1.0));
  v128_t vs = wasm_f32x4_splat(invScale);
  int rawFloats = rawCount * 2, i = 0;
  for (; i + 4 <= rawFloats; i += 4)
    wasm_v128_store(job.normalized + i,
                    wasm_f32x4_mul(wasm_v128_load(job.normalized + i), vs));
  for (; i < rawFloats; i++)
    job.normalized[i] *= invScale;

  static void *result[3];
  result[0] = m;
  result[1] = job.normalized;
  result[2] = job.points;
  return result;
}
