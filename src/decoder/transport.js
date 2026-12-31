// The native Control struct contains diagnostics followed by the selected
// frame. Only freshly verified frames may prime the next window's cache.
const errors = [
  null,
  'No parity-validated TMCC frame',
  'Unsupported broadcast: TMCC identifies a non-television system',
  'Unsupported broadcast: differential modulation segment',
  'Unsupported broadcast: requires partial-reception QPSK, one-segment layer A',
  'No transport packet synchronization',
];
export function readTransport({ api, ints, doubles }, control, status, alignment, packets) {
  const [
    tmccFrames,
    tmccCorrected,
    tmccCandidates,
    tmccParityFailures,
    tmccInvalidFields,
    start,
    sync,
    corrected,
    combined,
    systemId,
    segmentType,
    modulation,
    rateIndex,
    depth,
    segments,
    partial,
  ] = ints(control, 16);
  const frame =
    status !== 1
      ? {
          start,
          sync,
          corrected,
          combined: !!combined,
          systemId,
          segmentType,
          modulation,
          rateIndex,
          interleave: depth < 0 ? undefined : depth,
          segments,
          partial: !!partial,
        }
      : null;
  const info = {
    tmccFrames,
    tmccCorrected,
    tmccCandidates,
    tmccParityFailures,
    tmccInvalidFields,
    tmccCached: !!frame && !tmccFrames,
    tmccCombined: !!tmccFrames && !!combined,
    parameters: frame ?? null,
  };
  if (alignment) {
    const [score, phase] = doubles(alignment, 2);
    info.syncScore = score;
    info.puncturePhase = phase < 0 ? undefined : phase;
  }
  if (status) return { ...info, bytes: new Uint8Array(), error: errors[status] };
  const [ptr, validPackets, failedPackets, phase, correctedBytes] = ints(packets, 5);
  const bytes = new Uint8Array(api.memory.buffer, ptr, validPackets * 188).slice();
  return {
    ...info,
    bytes,
    validPackets,
    failedPackets,
    phase: phase < 0 ? null : phase,
    ...(phase < 0 ? {} : { correctedBytes }),
  };
}
