import { SAMPLE_RATE, TUNER_OFFSET, ANALYSIS_RATE, FFT_SIZE } from './constants.js';
import { readTransport } from './transport.js';

const stages = [
  'Spectrum and resampling',
  'OFDM synchronization',
  'OFDM FFT',
  'Pilot search and equalization',
  'TMCC',
  'Time deinterleaving',
  'Viterbi decoding',
  'Byte deinterleaving and RS correction',
];

export function runDecoder(decoder, bytes, options, report = () => {}) {
  const { api, ints, doubles, plot } = decoder;
  const {
    sampleRate = SAMPLE_RATE,
    offset = TUNER_OFFSET,
    decode = false,
    live = false,
    resume = false,
  } = options;
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length % 2 ||
    bytes.length < 524288 ||
    bytes.length > 24576000
  )
    throw new Error('Select 0.125–6 seconds of unsigned 8-bit I/Q data');
  if (
    !Number.isFinite(sampleRate) ||
    Math.abs(sampleRate - SAMPLE_RATE) > 100 ||
    !Number.isFinite(offset) ||
    Math.abs(offset - TUNER_OFFSET) > 1000
  )
    throw new Error('IQ requires 2.048 MS/s and a +400 kHz tuner offset');
  const timings = {};
  let current = 'Input',
    started = performance.now();
  function stage(index, value, total) {
    const name =
      index === 5
        ? stages[index] + ' I=' + value
        : index === 6
          ? stages[index] + ' ' + value + '/' + total
          : stages[index];
    const now = performance.now();
    timings[current] = now - started;
    started = now;
    current = name;
    report(name);
  }
  decoder.input(bytes);
  const stream = decode;
  const hint = resume ? null : options.hint;
  if (!resume) {
    const cache = api.prediction(
      hint?.guard ?? 0,
      hint?.timing ?? 0,
      hint?.clockPpm ?? 0,
      hint?.totalCfoHz ?? 0,
      hint?.elapsed ?? 0,
      hint?.integerCfoBins ?? 0,
      hint?.firstSpPhase ?? 0,
    );
    const f = hint?.parameters;
    if (f)
      ints(cache, 11).set([
        f.start,
        f.sync,
        f.corrected,
        f.combined,
        f.systemId,
        f.segmentType,
        f.modulation,
        f.rateIndex,
        f.interleave ?? -1,
        f.segments,
        f.partial,
      ]);
  }
  const [front, syncResult, eq, symbols, ...transport] = decoder.decode(
    stage,
    bytes.length / 2,
    sampleRate,
    offset,
    stream,
    resume,
    live || decode,
    decode,
  );
  const [status, x, y, spectrumFrames] = ints(front, 4);
  const [clippedPercent, , spectrumFrameCount] = doubles(status, 3);
  const [sync, folded] = ints(syncResult, 2);
  const [quality, raw, points] = ints(eq, 3);
  const [timing, clockPpm, cpCorrelation, guard, fractionalCfoHz, ...scores] = doubles(sync, 9);
  const guardCandidates = {};
  scores.forEach((score, i) => {
    if (score >= 0) guardCandidates[256 >> i] = score;
  });
  const [pilotCoherence, integerCfoBins, firstSpPhase, evm, dataPoints, rawCount, pointCount] =
    doubles(quality, 7);
  const locked = cpCorrelation > 0.5 && pilotCoherence > 0.8;
  const metrics = {
    mode: 3,
    sampleRate,
    offset,
    symbols,
    clippedPercent,
    timing,
    clockPpm,
    cpCorrelation,
    guard,
    guardRatio: '1/' + FFT_SIZE / guard,
    fractionalCfoHz,
    guardCandidates,
    pilotCoherence,
    integerCfoBins,
    firstSpPhase,
    evmPercent: dataPoints ? 100 * evm : null,
    merDb: evm > 0 ? -20 * Math.log10(evm) : null,
    dataPoints,
    totalCfoHz: fractionalCfoHz + (integerCfoBins * ANALYSIS_RATE) / FFT_SIZE,
    locked,
    clearQpsk: locked && dataPoints > 0 && evm < 0.25,
  };
  // Transfer independent copies. Never detach the worker's WASM memory.
  const result = {
    metrics,
    timings,
    spectrum: {
      x: plot(x, 4096),
      y: plot(y, 4096),
      frames: plot(spectrumFrames, spectrumFrameCount * 1024),
      frameCount: spectrumFrameCount,
      frameBins: 1024,
    },
    correlation: plot(folded, FFT_SIZE + guard),
    raw: plot(raw, 2 * rawCount),
    points: plot(points, 2 * pointCount),
  };
  if (decode) result.transport = readTransport(decoder, ...transport);
  timings[current] = performance.now() - started;
  return result;
}
