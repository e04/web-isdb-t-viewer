import { BLOCK_SAMPLES } from './windows.js';

// Always keep four requests outstanding, consuming in submission order.
export async function* readBlocks(device, signal) {
  const read = () =>
    device.readSamples(BLOCK_SAMPLES).then(
      (data) => ({ data }),
      (error) => ({ error }),
    );
  const reads = Array.from({ length: 4 }, read);
  while (!signal.aborted) {
    let timer, stop;
    const timeout = new Promise((resolve, reject) => {
      stop = () => resolve(null);
      signal.addEventListener('abort', stop, { once: true });
      timer = setTimeout(
        () => reject(new Error('USB read timed out. Reconnect the receiver.')),
        5000,
      );
    });
    const packet = await Promise.race([reads.shift(), timeout]).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    });
    if (signal.aborted || !packet) return;
    if (packet.error) throw packet.error;
    if (packet.data === null) return;
    reads.push(read());
    yield packet.data;
  }
}
