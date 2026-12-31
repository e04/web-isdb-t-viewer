import RtlSdr from './rtlsdr.js';
import { SAMPLE_RATE, TUNER_OFFSET } from '../decoder/constants.js';

export async function selectDevice(signal) {
  const permitted = await RtlSdr.getDevices();
  if (signal.aborted) return null;
  return permitted.length === 1 ? permitted[0] : RtlSdr.requestDevice();
}

export function watchDisconnect(device, disconnect, usb = globalThis.navigator?.usb) {
  const listener = (event) => {
    if (event.device === device._usbDevice?._device) disconnect();
  };
  usb?.addEventListener('disconnect', listener);
  return () => usb?.removeEventListener('disconnect', listener);
}

export async function tune(device, center, gain, signal) {
  await device.setGain(gain);
  signal.throwIfAborted();
  const sampleRate = await device.setSampleRate(SAMPLE_RATE);
  signal.throwIfAborted();
  const tuned = await device.setCenterFrequency(center + TUNER_OFFSET);
  signal.throwIfAborted();
  await device.resetBuffer();
  signal.throwIfAborted();
  return { sampleRate, offset: tuned - center, live: true };
}
