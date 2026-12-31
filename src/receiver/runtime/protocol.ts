import type { ReceptionResult, TransportStats } from '../types';

export interface Capture {
  bytes: Uint8Array<ArrayBuffer>;
  firstSample: number;
}
export interface FullCapture extends Capture {
  capturedAt: number;
  readyAt: number;
}
export interface JobOptions {
  decode: boolean;
  live: boolean;
  sampleRate: number;
  offset: number;
}
interface JobId {
  sessionId: number;
  jobId: number;
  firstSample: number;
}
export interface JobRequest extends JobId {
  buffer: ArrayBuffer;
  processTransport?: boolean;
  transportPort?: MessagePort | null;
  options: JobOptions;
}
export interface Measurement extends Omit<ReceptionResult, 'firstSample'> {
  workerStartupMs?: number;
  raw: Float32Array;
  correlation: Float32Array;
  timings: Record<string, number>;
}
export interface Decoded extends Measurement {
  delivery?: import('../../media/live-transport.js').TransportMeta & {
    direct: boolean;
    programInformation: import('../types').ProgramInformation | null;
  };
  transport: Omit<TransportStats, 'firstSample' | 'timings'> & { bytes: Uint8Array };
}
export type JobResponse = JobId &
  (
    | { type: 'progress'; stage: string }
    | { type: 'monitored'; startedAt: number; result: Measurement }
    | { type: 'decoded'; startedAt: number; result: Decoded }
    | { type: 'failure'; error: string }
  );

export interface RuntimeEvents {
  drop: () => void;
  decoded: (
    result: Decoded,
    capture: FullCapture,
    timing: { decodeMs: number; waitMs: number },
  ) => void;
  error: (error: Error) => void;
  stage: (name: string) => void;
  signal: (result: Measurement, firstSample: number) => void;
  disabled: (error: Error) => void;
  monitorError: (error: Error) => void;
  gain: (value: number) => void;
  progress: (value: number) => void;
}
type Radio = NonNullable<Awaited<ReturnType<typeof import('../../radio/device.js').selectDevice>>>;
export interface CaptureSource extends Omit<Radio, 'readSamples' | 'resetBuffer' | 'close'> {
  readSamples(count: number): Promise<ArrayBuffer | null>;
  resetBuffer(): Promise<void> | void;
}
export interface RuntimeOptions {
  device: CaptureSource;
  options: Omit<JobOptions, 'decode'>;
  controller: import('./gain-controller.js').GainController | null;
  signal: AbortSignal;
  sessionId: number;
  workerFactory?: () => Worker;
  getStream?: () => import('../../media/live-transport.js').LiveTransport | null;
  events: RuntimeEvents;
}
