import type { LiveTransport } from '../media/live-transport.js';
export interface ReceptionResult {
  points: Float32Array;
  spectrum: {
    x: Float32Array;
    y: Float32Array;
    frames?: Float32Array;
    frameCount?: number;
    frameBins?: number;
  };
  metrics: {
    locked: boolean;
    clockPpm: number | null;
    clearQpsk: boolean;
    cpCorrelation: number;
    pilotCoherence: number;
    evmPercent: number | null;
    merDb: number | null;
    totalCfoHz: number;
    clippedPercent: number;
    symbols: number;
    guardRatio: string;
  };
  firstSample: number;
}
export interface TransportStats {
  firstSample: number;
  timings: Record<string, number>;
  validPackets?: number;
  failedPackets?: number;
  correctedBytes?: number;
  tmccFrames: number;
  tmccCorrected: number;
  tmccCombined: boolean;
  tmccCached: boolean;
  tmccCandidates: number;
  tmccParityFailures: number;
  tmccInvalidFields: number;
  error?: string;
  parameters?: { rateIndex: number; interleave?: number } | null;
}
export interface ProgramEvent {
  id: number;
  title: string;
  description: string;
  start: number | null;
  end: number | null;
}
export interface ProgramInformation {
  serviceId: number;
  stationName: string;
  current: ProgramEvent | null;
  next: ProgramEvent | null;
}
export type Phase = 'Disconnected' | 'Connecting' | 'Ready' | 'Tuning' | 'Receiving' | 'Stopping';
export interface Configuration {
  channel: number;
  gain: number | 'adaptive' | 'auto';
}
export interface ReceiverState {
  phase: Phase;
  programInformation: ProgramInformation | null;
  status: string;
  connected: boolean;
  busy: boolean;
  running: boolean;
  error: string;
  logs: string[];
  result: ReceptionResult | null;
  transport: TransportStats | null;
  playbackError: string;
  workerStartupMs: number;
  waitMs: number;
  stream: LiveTransport | null;
  dropped: number;
  latency: number;
  progress: number;
  recoveries: number;
  decodeMs: number;
  activeGain: number | null;
}
