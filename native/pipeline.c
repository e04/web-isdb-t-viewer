#include "decoder.h"

typedef struct {
  int guard, offset, phase, symbols;
  double timing, ppm, cfo, elapsed;
} Hint;
static Hint hint;
static int aligned, historyDepth, historyRate;

void *synchronize(int, double, double, double);
int symbols(void);
void *equalize(int, int, int);
int deinterleave(int, int, int);
void remember(int);
void frontend_reset(void);

// Rolling windows receive a prediction from the scheduler. A continuous
// stream instead advances by the actual filtered sample count.
static Frame cached;
void decoder_reset(void) {
  hint = (Hint){0};
  aligned = 0;
  historyDepth = -1;
  historyRate = -1;
  cached = (Frame){0};
  resetControl();
  frontend_reset();
}
Frame *prediction(int guard, double timing, double ppm, double cfo,
                  double elapsed, int offset, int phase) {
  hint = (Hint){guard, offset, phase, 0, timing, ppm, cfo, elapsed};
  historyDepth = -1;
  cached = (Frame){0};
  resetControl();
  return &cached;
}
static void *lock_signal(int resume, double elapsed) {
  if (resume)
    hint.elapsed = elapsed;
  return synchronize(hint.guard, hint.timing - hint.elapsed, hint.ppm,
                     hint.cfo);
}
static double advance(void) {
  return (hint.elapsed + job.sync.timing - hint.timing) /
         ((1024 + hint.guard) * (1 + hint.ppm * 1e-6));
}
static int transform_symbols(void) {
  int count = symbols();
  if (hint.symbols && hint.guard == job.sync.guard) {
    int skip = hint.symbols - nearest(advance());
    if (skip < 0 || skip > 4 || skip >= count)
      hint.guard = 0;
    else {
      job.symbols -= skip;
      job.sync.timing +=
          skip * (1024 + job.sync.guard) * (1 + job.sync.ppm * 1e-6);
    }
  }
  return job.symbols;
}
static double total_cfo(void) {
  return job.sync.cfo + job.quality.offset * RATE / 1024;
}
static int tracked(void) {
  return job.sync.score >= .2 && job.quality.score >= .42;
}
static void *estimate(int decode) {
  int same = hint.guard == job.sync.guard;
  double distance = same ? advance() : 0;
  int expected = same ? (hint.phase + nearest(distance)) % 4 : -1;
  void *result = equalize(hint.offset, expected, decode);
  aligned = same && tracked() && fabs(total_cfo() - hint.cfo) <= RATE / 2048 &&
            fabs(distance - nearest(distance)) * (1024 + hint.guard) *
                    (1 + hint.ppm * 1e-6) <=
                hint.guard / 2. &&
            expected == job.quality.phase;
  return result;
}

static int start_fec(int rate, int depth) {
  if (rate < 0 || rate > 4 ||
      (depth != 0 && depth != 1 && depth != 2 && depth != 4))
    return 0;
  int reuse = aligned && hint.symbols && hint.offset == job.quality.offset &&
              (hint.phase + hint.symbols) % 4 == job.quality.phase &&
              historyDepth == depth && historyRate == rate;
  return deinterleave(rate, depth, reuse);
}
static void finish(int rate, int depth) {
  hint = (Hint){0};
  if (tracked())
    hint = (Hint){
        job.sync.guard,  job.quality.offset, job.quality.phase, job.symbols,
        job.sync.timing, job.sync.ppm,       total_cfo(),       0};
  historyDepth = tracked() && depth >= 0 && depth <= 4 ? depth : -1;
  historyRate = rate;
  remember(historyDepth);
}

// The sole host callback reports stage boundaries. No sample or symbol data
// crosses this interface. Result pointers stay valid until the next plan().
__attribute__((import_module("env"), import_name("progress"))) extern void
progress(int stage, int index, int count);
enum Stage { INPUT, SYNC, FFT, EQ, TMCC, DEINTERLEAVE, VITERBI, RS };
enum Status { OK, NO_FRAME, NOT_TV, DIFFERENTIAL, UNSUPPORTED, NO_SYNC };
void *frontend(int, double, double, int, int, int);
Control *tmcc(int, int);
double *decode_phase(int);
int *recover(void);
typedef struct {
  void *front, *sync, *quality;
  int symbols;
  Control *control;
  int status;
  double *alignment;
  int *packets;
} Result;
static Result result;

static int transport(int stream) {
  progress(TMCC, 0, 0);
  int useTmccHist = stream && aligned && hint.symbols > 0;
  int saveTmccHist = stream && tracked();
  Control *c = result.control = tmcc(useTmccHist, saveTmccHist);
  if (!c->frames) {
    if (!aligned || c->invalid || !cached.partial)
      return NO_FRAME;
    c->frame = cached;
  }
  Frame f = c->frame;
  if (f.system)
    return NOT_TV;
  if (f.segment)
    return DIFFERENTIAL;
  if (f.modulation != 1 || f.segments != 1 || !f.partial)
    return UNSUPPORTED;
  progress(DEINTERLEAVE, f.depth, 0);
  int phases = start_fec(f.rate, f.depth);
  if (!phases)
    return UNSUPPORTED;
  for (int phase = 0; phase < phases; phase++) {
    progress(VITERBI, phase + 1, phases);
    result.alignment = decode_phase(phase);
    if (result.alignment[0] > .85)
      break;
  }
  if (result.alignment[0] < .15)
    return NO_SYNC;
  progress(RS, 0, 0);
  result.packets = recover();
  return OK;
}
Result *decode(int samples, double rate, double offset, int stream, int resume,
               int track, int full) {
  result = (Result){0};
  progress(INPUT, 0, 0);
  void **front = frontend(samples, rate, offset, stream, resume, track);
  result.front = front;
  progress(SYNC, 0, 0);
  result.sync = lock_signal(resume, ((double *)front[0])[1]);
  progress(FFT, 0, 0);
  result.symbols = transform_symbols();
  progress(EQ, 0, 0);
  result.quality = estimate(full);
  if (full) {
    result.status = transport(stream);
    if (stream) {
      Frame f = job.control.frame;
      int good = result.packets && result.packets[1] > 0;
      int validOneSeg = job.control.frames > 0 && !f.system && !f.segment &&
                        f.modulation == 1 && f.segments == 1 && f.partial;
      int keep = good || validOneSeg;
      finish(keep ? f.rate : -1, keep ? f.depth : -1);
      // Never extend the lifetime of a cached frame on a cache hit.
      cached = keep && job.control.frames ? f : (Frame){0};
    }
  }
  return &result;
}
