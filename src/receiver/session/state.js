// @ts-check
/** @param {import('../types').Phase} phase */
export function lifecycle(phase) {
  return {
    phase,
    connected: ['Ready', 'Tuning', 'Receiving'].includes(phase),
    running: phase === 'Receiving' || phase === 'Tuning',
    busy: ['Connecting', 'Tuning', 'Stopping'].includes(phase),
  };
}

/** @type {import('../types').ReceiverState} */
export const initialState = {
  ...lifecycle('Disconnected'),
  status: 'Disconnected',
  error: '',
  logs: [],
  result: null,
  transport: null,
  playbackError: '',
  waitMs: 0,
  workerStartupMs: 0,
  stream: null,
  programInformation: null,
  dropped: 0,
  latency: 0,
  progress: 0,
  recoveries: 0,
  decodeMs: 0,
  activeGain: null,
};
