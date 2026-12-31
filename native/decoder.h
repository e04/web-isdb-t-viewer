#pragma once
#include <math.h>
#include <stdint.h>
#include <string.h>
#include <wasm_simd128.h>

#define TAU (2 * M_PI)
#define RATE (1024 / 0.001008)
#define HISTORY (95 * 4 + 384)
#define PLOT 40000
typedef uint8_t byte;
typedef struct {
  double timing, ppm, score, guard, cfo, candidates[4];
} Sync;
typedef struct {
  double score, offset, phase, evm, count, rawCount, pointCount;
} Quality;
typedef struct {
  int start, sync, corrected, combined, system, segment, modulation, rate,
      depth, segments, partial;
} Frame;
typedef struct {
  int frames, corrected, candidates, failures, invalid;
  Frame frame;
} Control;

// One synchronous job per instance. Buffer lifetimes are laid out in plan().
typedef struct {
  float *iq, *carriers, *points, *normalized;
  int16_t *soft;
  byte *input, *bits, *packed, *packets, *ts;
  int samples, symbols, track;
  Sync sync;
  Quality quality;
  Control control;
} Job;
extern Job job;
extern byte mask[432];
extern double pilot[432];
extern int channels[4][384];
extern const byte parityTable[273];
extern int16_t carrierHistory[HISTORY * 864];
extern int carrierHistorySize;
void initControl(void);
void resetControl(void);
void initRs(void);
void decoder_reset(void);
int correct(byte *data);
void fir(const float *, const float *, float *, double, double, double, int);
int trellis(const int16_t *, int, const byte *, int, int, int, byte *);
void transform(double *, double *, int);
void transform_f32(float *, float *, int);
void ofdm_symbol_f32(const float *, int, double, double, double, double, double,
                     float *, float *);
void cp_fold_tiled(const float *, int, int, int, int, float *, float *);
void cp_fold_notrack(const float *, int, int, int, float *);
void cp_cfo_sum(const float *, int, int, double, double, double *, double *);
void equalize_symbol(const float *, const float *, int, int, const float *,
                     const double *, const byte *, int, float *, float *,
                     float *, double *, int *, int *, int *, double *);
static inline int nearest(double x) { return (int)floor(x + 0.5); }
