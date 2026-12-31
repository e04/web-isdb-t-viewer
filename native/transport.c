#include "decoder.h"

static const int periods[] = {2, 4, 6, 10, 14},
                 perFrame[] = {48, 64, 72, 80, 84};
static const byte patterns[][14] = {{1, 1},
                                    {1, 1, 0, 1},
                                    {1, 1, 0, 1, 1, 0},
                                    {1, 1, 0, 1, 1, 0, 0, 1, 1, 0},
                                    {1, 1, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0}};
static int rate, length, packedSize, sync;
static double alignment[2];
static byte randomizer[84 * 204];

static inline int16_t quantize(float a) {
  float v = fmaxf(-2.0f, fminf(2.0f, a));
  return (int16_t)lrintf(v * 256.0f);
}

// Combine frequency permutation, time delay and 120-carrier Q delay
// into a single gather. Quantize soft values directly to int16_t (Q8).
int deinterleave(int index, int depth, int useHistory) {
  rate = index;
  int prefix = useHistory ? carrierHistorySize : 0;
  int first = ((int)job.quality.phase + 4 - prefix % 4) % 4;
  int symbols = job.symbols + prefix - 95 * depth;
  length = symbols > 0 ? symbols * 768 - 240 : 0;
  for (int j = 0; j < symbols; j++) {
    for (int k = 0; k < 384; k++) {
      int t = j + depth * ((5 * k) % 96), i = 2 * (384 * j + k);
      int cIdx = 2 * channels[(first + t) & 3][k];
      int16_t q0, q1;
      if (t < prefix) {
        const int16_t *h = carrierHistory + t * 864 + cIdx;
        q0 = h[0];
        q1 = h[1];
      } else {
        const float *v = job.carriers + (t - prefix) * 864 + cIdx;
        q0 = quantize(v[0]);
        q1 = quantize(v[1]);
      }
      if (i < length)
        job.soft[i] = q0;
      if (i >= 240)
        job.soft[i - 239] = q1;
    }
  }
  alignment[0] = 0;
  alignment[1] = -1;
  return index ? periods[index] : 1;
}

double *decode_phase(int phase) {
  int period = periods[rate], ones = 0;
  for (int i = 0; i < period; i++)
    ones += patterns[rate][i];
  int steps = (int)(((double)length / ones) * period / 2);
  int used =
      trellis(job.soft, length, patterns[rate], period, phase, steps, job.bits);

  // Single-pass 0x47 sync byte search across all 8 bit shifts and 204 offsets.
  // If the leading window is faded (score < 0.50), scan later windows so a
  // burst fade at the start of the chunk cannot lose packet synchronization.
  int hits[8][204];
  int maxBytes = used / 8;
  int startByte = 204 * 12;
  const byte *b = job.bits;
  int best = -1;
  int winStart = startByte;
  while (winStart < maxBytes) {
    int remaining = maxBytes - winStart;
    int limitBytes =
        remaining < 204 * 166 ? maxBytes : winStart + 204 * 150;
    memset(hits, 0, sizeof hits);
    for (int i = winStart; i < limitBytes; i++) {
      int pos = i % 204;
      uint32_t w = ((uint32_t)b[i] << 8) | (i + 1 < maxBytes ? b[i + 1] : 0);
      if ((w >> 8) == 0x47)
        hits[0][pos]++;
      if (((w >> 7) & 0xff) == 0x47)
        hits[1][pos]++;
      if (((w >> 6) & 0xff) == 0x47)
        hits[2][pos]++;
      if (((w >> 5) & 0xff) == 0x47)
        hits[3][pos]++;
      if (((w >> 4) & 0xff) == 0x47)
        hits[4][pos]++;
      if (((w >> 3) & 0xff) == 0x47)
        hits[5][pos]++;
      if (((w >> 2) & 0xff) == 0x47)
        hits[6][pos]++;
      if (((w >> 1) & 0xff) == 0x47)
        hits[7][pos]++;
    }
    for (int shift = 0; shift < 8; shift++) {
      int n = (used - shift) / 8;
      int end = n < limitBytes ? n : limitBytes;
      for (int position = 0; position < 204; position++) {
        int total = end > position + winStart
                        ? (end - 1 - position - winStart) / 204 + 1
                        : 0;
        if (winStart > startByte && total < 16)
          continue;
        int h = hits[shift][position];
        // Guard against counting the last byte when shift > 0 shortens end by 1.
        if (shift > 0 && end < limitBytes) {
          int lastIdx = position + winStart + total * 204;
          if (lastIdx < limitBytes &&
              ((((uint32_t)b[lastIdx] << 8) |
                (lastIdx + 1 < maxBytes ? b[lastIdx + 1] : 0)) >>
                   (8 - shift) &
               0xff) == 0x47)
            h--;
        }
        double score = total ? (double)h / total : 0;
        if (score > alignment[0]) {
          alignment[0] = score;
          alignment[1] = phase;
          best = shift;
          sync = position;
          packedSize = n;
        }
      }
    }
    if (alignment[0] >= 0.50 || limitBytes >= maxBytes)
      break;
    winStart = limitBytes;
  }
  if (best == 0) {
    memcpy(job.packed, b, packedSize);
  } else if (best > 0) {
    int rshift = 8 - best;
    for (int i = 0; i < packedSize; i++)
      job.packed[i] = (byte)((b[i] << best) | (b[i + 1] >> rshift));
  }
  return alignment;
}

static int descramble(int p, int phase, byte *data) {
  const byte *key = randomizer + ((p + phase) % perFrame[rate]) * 204,
             *in = job.packets + 204 * p;
  data[0] = in[203];
  for (int i = 0; i < 203; i++)
    data[i + 1] = in[i] ^ key[i];
  int corrected = correct(data);
  return data[0] == 0x47 ? corrected : -1;
}
int *recover(void) {
  int start = (sync + 1) % 204, packets = (packedSize - start) / 204;
  for (int i = 0; i < packets * 204; i++) {
    int from = i - 204 * (11 - i % 12);
    job.packets[i] = from < 0 ? 0 : job.packed[start + from];
  }
  int reg = 0xa9;
  for (int i = 0; i < perFrame[rate] * 204; i++) {
    for (int j = 0; j < 8; j++)
      reg = ((reg << 1) | (((reg >> 13) ^ (reg >> 14)) & 1)) & 0x7fff;
    randomizer[i] = reg;
  }
  byte data[204];
  int best = -1, score = 0;
  for (int phase = 0; phase < perFrame[rate]; phase++) {
    int good = 0;
    for (int p = 12; p < packets && p < 28; p++)
      good += descramble(p, phase, data) >= 0;
    if (good > score) {
      score = good;
      best = phase;
    }
  }
  // If a burst fade hit the leading packets, sample across the entire chunk
  // so valid packets later in the capture are still recovered.
  if (score < 4 && packets > 28) {
    int step = (packets - 12) / 48;
    if (step < 1)
      step = 1;
    for (int phase = 0; phase < perFrame[rate]; phase++) {
      int good = 0;
      for (int p = 12; p < packets; p += step)
        good += descramble(p, phase, data) >= 0;
      if (good > score) {
        score = good;
        best = phase;
      }
    }
  }
  int valid = 0, corrected = 0;
  if (best >= 0)
    for (int p = 12; p < packets; p++) {
      int n = descramble(p, best, data);
      if (n < 0)
        continue;
      memcpy(job.ts + 188 * valid++, data, 188);
      corrected += n;
    }
  static int result[5];
  result[0] = (int)(uintptr_t)job.ts;
  result[1] = valid;
  result[2] = packets > 12 ? packets - 12 - valid : 0;
  result[3] = best;
  result[4] = corrected;
  return result;
}
