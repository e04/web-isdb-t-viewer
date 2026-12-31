import { useCallback, useEffect, useState } from 'react';
import { Receiver, initialState } from '../receiver/receiver.js';
import type { LiveTransport } from '../media/live-transport.js';
import type { Configuration } from '../receiver/types';
import { channels } from '../receiver/channels.js';

function parseGain(value: string): Configuration['gain'] {
  return value === 'auto' || value === 'adaptive' ? value : Number(value);
}
const channelOptions = channels.map(({ channel, center }) => ({
  value: String(channel),
  label: `CH ${channel} · ${(center / 1e6).toFixed(3)} MHz`,
}));
const gains = [
  0, 0.9, 1.4, 2.7, 3.7, 7.7, 8.7, 12.5, 14.4, 15.7, 16.6, 19.7, 20.7, 22.9, 25.4, 28, 29.7, 32.8,
  33.8, 36.4, 37.2, 38.6, 40.2, 42.1, 43.4, 43.9, 44.5, 48, 49.6,
];
const gainOptions = [
  { value: 'auto', label: 'Auto' },
  { value: 'adaptive', label: 'Adaptive' },
  ...gains.map((gain) => ({ value: String(gain), label: `${gain.toFixed(1)} dB` })),
];
function preference(key: string, fallback: string, choices: { value: string }[]) {
  try {
    const value = localStorage.getItem(key);
    return choices.some((choice) => choice.value === value) ? value! : fallback;
  } catch {
    return fallback;
  }
}
export function useReceiver() {
  const [state, setState] = useState(initialState);
  const [receiver] = useState(() => new Receiver(setState));
  const [channel, setChannel] = useState(() => preference('isdb-channel', '27', channelOptions));
  const [gain, setGain] = useState(() => preference('isdb-gain', 'adaptive', gainOptions));
  const supported = window.isSecureContext && 'usb' in navigator;
  const reportPlaybackError = useCallback(
    (message: string) => receiver.logError(message),
    [receiver],
  );
  const recoverPlayback = useCallback(
    (stream: LiveTransport, message: string) => receiver.recoverPlayback(stream, message),
    [receiver],
  );
  useEffect(() => {
    const instance = receiver;
    const unload = () => {
      void instance.stop();
    };
    window.addEventListener('pagehide', unload);
    return () => {
      window.removeEventListener('pagehide', unload);
      void instance.stop();
    };
  }, [receiver]);
  useEffect(() => {
    try {
      localStorage.setItem('isdb-channel', channel);
      localStorage.setItem('isdb-gain', gain);
    } catch {
      /* Private browsing may disallow storage. */
    }
  }, [channel, gain]);

  return {
    state,
    channel,
    gain,
    channelOptions,
    gainOptions,
    supported,
    reportPlaybackError,
    recoverPlayback,
    connect: () => void receiver.request({ channel: Number(channel), gain: parseGain(gain) }),
    stop: () => void receiver.stop(),
    changeChannel: (value: string | null) => {
      if (!value) return;
      setChannel(value);
      void receiver.configure({ channel: Number(value) });
    },
    changeGain: (value: string | null) => {
      if (!value) return;
      setGain(value);
      void receiver.configure({ gain: parseGain(value) });
    },
  };
}
