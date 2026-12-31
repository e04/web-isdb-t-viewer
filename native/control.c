#include "decoder.h"

// 82 parity checks for B20..203. XOR pairs of columns to repair two bits.
typedef unsigned __int128 Syndrome;
static Syndrome columns[184];
void initControl(void) {
  for (int i = 0; i < 184; i++)
    for (int row = 0; row < 82; row++)
      if (parityTable[i + 89 - row])
        columns[i] |= (Syndrome)1 << row;
}
static int repair(byte *frame) {
  Syndrome s = 0;
  for (int i = 0; i < 184; i++)
    if (frame[i + 20])
      s ^= columns[i];
  if (!s)
    return 0;
  for (int i = 0; i < 184; i++)
    if (s == columns[i]) {
      frame[i + 20] ^= 1;
      return 1;
    }
  for (int i = 0; i < 184; i++)
    for (int j = i + 1; j < 184; j++)
      if (s == (columns[i] ^ columns[j])) {
        frame[i + 20] ^= 1;
        frame[j + 20] ^= 1;
        return 2;
      }
  return -1;
}
static int field(const byte *bits, int n) {
  int v = 0;
  for (int i = 0; i < n; i++)
    v = v * 2 + bits[i];
  return v;
}
static void accept(byte *f, int start, int sync, int combined) {
  Control *c = &job.control;
  int corrected = repair(f);
  if (corrected < 0) {
    if (!combined)
      c->failures++;
    return;
  }
  int system = field(f + 20, 2), segment = field(f + 17, 3);
  if (system > 1 || (segment != 0 && segment != 7)) {
    c->invalid++;
    return;
  }
  int depth = field(f + 34, 3);
  if (!c->frames || (c->frame.corrected && !corrected))
    c->frame = (Frame){start,
                       sync,
                       corrected,
                       combined,
                       system,
                       segment,
                       field(f + 28, 3),
                       field(f + 31, 3),
                       depth < 4 ? (int[]){0, 1, 2, 4}[depth] : -1,
                       field(f + 37, 4),
                       f[27]};
  c->frames++;
  if (corrected)
    c->corrected++;
}
static float tmccHistVotes[204];
static float tmccLastCarriers[8];
static int tmccHistLen;

void resetControl(void) { tmccHistLen = 0; }

Control *tmcc(int useHistory, int saveHistory) {
  const int bins[] = {101, 131, 286, 349};
  byte *bits = job.bits;
  float *votes = (float *)job.soft;
  job.control = (Control){0};

  int prefix = (useHistory && tmccHistLen > 0) ? tmccHistLen : 0;
  for (int i = 0; i < prefix; i++) {
    votes[i] = tmccHistVotes[i];
    bits[i] = votes[i] < 0;
  }
  if (prefix > 0 && job.symbols > 0) {
    double vote = 0;
    for (int i = 0; i < 4; i++) {
      const float *a = job.carriers + bins[i] * 2;
      const float *b = tmccLastCarriers + i * 2;
      vote += fmax(-2, fmin(2, (double)a[0] * b[0] + (double)a[1] * b[1]));
    }
    votes[prefix] = (float)vote;
    bits[prefix] = vote < 0;
  } else {
    votes[0] = 0;
    bits[0] = 0;
  }
  for (int j = 1; j < job.symbols; j++) {
    double vote = 0;
    for (int i = 0; i < 4; i++) {
      const float *a = job.carriers + j * 864 + bins[i] * 2, *b = a - 864;
      vote += fmax(-2, fmin(2, (double)a[0] * b[0] + (double)a[1] * b[1]));
    }
    votes[prefix + j] = (float)vote;
    bits[prefix + j] = vote < 0;
  }
  int total = prefix + job.symbols;

  if (saveHistory && job.symbols > 0) {
    int keep = total > 204 ? 204 : total;
    memcpy(tmccHistVotes, votes + (total - keep), (size_t)keep * sizeof(float));
    tmccHistLen = keep;
    const float *last = job.carriers + (job.symbols - 1) * 864;
    for (int i = 0; i < 4; i++) {
      tmccLastCarriers[i * 2] = last[bins[i] * 2];
      tmccLastCarriers[i * 2 + 1] = last[bins[i] * 2 + 1];
    }
  } else if (!saveHistory) {
    tmccHistLen = 0;
  }

  // Preserve first-seen group order including alternating sync polarity.
  int head[408] = {0}, tail[408], order[408], count = 0;
  int *next = (int *)(votes + total);
  byte frame[204];
  int firstStart = prefix > 0 ? 0 : 1;
  for (int start = firstStart; start + 204 <= total; start++) {
    int word = field(bits + start + 1, 16);
    int sync = __builtin_popcount(word ^ 0x35ee) <= 1 ? 0x35ee : 0xca11;
    if (__builtin_popcount(word ^ sync) > 1)
      continue;
    job.control.candidates++;
    memcpy(frame, bits + start, 204);
    accept(frame, start, sync, 0);
    int key = (start + (sync == 0xca11 ? 204 : 0)) % 408;
    if (!head[key]) {
      order[count++] = key;
      head[key] = start + 1;
    } else
      next[tail[key]] = start + 1;
    tail[key] = start;
    next[start] = 0;
  }
  if (!job.control.frames)
    for (int i = 0; i < count; i++) {
      int key = order[i], start = head[key] - 1;
      if (!next[start] || !next[next[start] - 1])
        continue;
      memcpy(frame, bits + start, 204);
      for (int bit = 17; bit < 204; bit++) {
        double sum = 0;
        for (int j = start; j >= 0; j = next[j] - 1)
          sum += votes[j + bit];
        frame[bit] = sum < 0;
      }
      accept(frame, start, key == start % 408 ? 0x35ee : 0xca11, 1);
    }
  // Soft-folded TMCC fallback when individual frames have >1 sync bit error.
  // Preserves alternating polarity and requires at least 3 agreeing frames.
  if (!job.control.frames && total >= 1 + 204 * 3) {
    int bestPhase = -1, bestAlt = 0;
    double bestScore = 0;
    for (int phase = 1; phase <= 204 && phase + 204 * 3 <= total; phase++) {
      for (int initAlt = 0; initAlt < 2; initAlt++) {
        int agreeing = 0;
        double totalCorr = 0;
        for (int start = phase, alt = initAlt; start + 204 <= total;
             start += 204, alt ^= 1) {
          int expected = alt ? 0xca11 : 0x35ee;
          int matched = 0;
          double corr = 0;
          for (int b = 0; b < 16; b++) {
            int eb = (expected >> (15 - b)) & 1;
            double v = votes[start + 1 + b];
            corr += eb ? -v : v;
            if (bits[start + 1 + b] == eb)
              matched++;
          }
          if (corr > 0 && matched >= 11) {
            agreeing++;
            totalCorr += corr;
          }
        }
        if (agreeing >= 3 && totalCorr > bestScore) {
          bestScore = totalCorr;
          bestPhase = phase;
          bestAlt = initAlt;
        }
      }
    }
    if (bestPhase >= 0) {
      memcpy(frame, bits + bestPhase, 204);
      for (int bit = 17; bit < 204; bit++) {
        double sum = 0;
        for (int start = bestPhase, alt = bestAlt; start + 204 <= total;
             start += 204, alt ^= 1) {
          int expected = alt ? 0xca11 : 0x35ee;
          int matched = 0;
          double corr = 0;
          for (int b = 0; b < 16; b++) {
            int eb = (expected >> (15 - b)) & 1;
            double v = votes[start + 1 + b];
            corr += eb ? -v : v;
            if (bits[start + 1 + b] == eb)
              matched++;
          }
          if (corr > 0 && matched >= 11)
            sum += votes[start + bit];
        }
        frame[bit] = sum < 0;
      }
      accept(frame, bestPhase, bestAlt ? 0xca11 : 0x35ee, 1);
    }
  }
  return &job.control;
}
