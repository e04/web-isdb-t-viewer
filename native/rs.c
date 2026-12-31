#include "decoder.h"

static byte powers[510], logs[256], synMul[16][256];
void initRs(void) {
  int v = 1;
  for (int i = 0; i < 255; i++) {
    powers[i] = powers[i + 255] = v;
    logs[v] = i;
    v <<= 1;
    if (v & 256)
      v ^= 0x11d;
  }
  for (int i = 0; i < 16; i++) {
    synMul[i][0] = 0;
    for (int x = 1; x < 256; x++)
      synMul[i][x] = powers[logs[x] + i];
  }
}
static byte mul(byte a, byte b) {
  return a && b ? powers[logs[a] + logs[b]] : 0;
}
static byte divide(byte a, byte b) {
  return a ? powers[logs[a] + 255 - logs[b]] : 0;
}
static int syndromes(const byte *data, byte *s) {
  int any = 0;
  for (int i = 0; i < 16; i++) {
    const byte *tab = synMul[i];
    byte v = 0;
    for (int j = 0; j < 204; j++)
      v = tab[v] ^ data[j];
    s[i] = v;
    any |= v;
  }
  return any;
}
// Shortened RS(204,188). Decode in place, verifying all syndromes again
// after solving the small error-magnitude system.
int correct(byte *data) {
  byte s[16], c[17] = {1}, b[17] = {1}, old[17], last = 1;
  if (!syndromes(data, s))
    return 0;
  int length = 0, m = 1;
  for (int n = 0; n < 16; n++) {
    byte d = s[n];
    for (int i = 1; i <= length; i++)
      d ^= mul(c[i], s[n - i]);
    if (!d) {
      m++;
      continue;
    }
    memcpy(old, c, 17);
    byte scale = divide(d, last);
    for (int i = 0; i + m < 17; i++)
      c[i + m] ^= mul(scale, b[i]);
    if (2 * length <= n) {
      length = n + 1 - length;
      memcpy(b, old, 17);
      last = d;
      m = 1;
    } else
      m++;
  }
  if (!length || length > 8)
    return -1;
  int pos[8], found = 0;
  for (int p = 0; p < 204; p++) {
    byte x = powers[255 - (203 - p)], v = c[length];
    for (int i = length - 1; i >= 0; i--)
      v = mul(v, x) ^ c[i];
    if (!v) {
      if (found == length)
        return -1;
      pos[found++] = p;
    }
  }
  if (found != length)
    return -1;
  byte a[8][9];
  for (int i = 0; i < length; i++) {
    for (int j = 0; j < length; j++)
      a[i][j] = powers[((203 - pos[j]) * i) % 255];
    a[i][length] = s[i];
  }
  for (int j = 0; j < length; j++) {
    int p = j;
    while (p < length && !a[p][j])
      p++;
    if (p == length)
      return -1;
    byte d = a[p][j];
    for (int i = j; i <= length; i++) {
      byte t = a[p][i];
      a[p][i] = a[j][i];
      a[j][i] = divide(t, d);
    }
    for (int row = 0; row < length; row++)
      if (row != j) {
        byte f = a[row][j];
        for (int i = j; i <= length; i++)
          a[row][i] ^= mul(f, a[j][i]);
      }
  }
  for (int i = 0; i < length; i++)
    data[pos[i]] ^= a[i][length];
  return syndromes(data, s) ? -1 : length;
}
