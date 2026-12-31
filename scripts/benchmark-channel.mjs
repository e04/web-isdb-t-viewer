import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cpus } from 'node:os';
import { loadDecoder } from '../src/decoder/wasm.js';
import { runDecoder } from '../src/decoder/pipeline.js';
import { syntheticIQ, noisyIQ, testPacket } from '../tests/synthetic-iq.js';
import { BLOCK_SAMPLES, WINDOW_BLOCKS } from '../src/receiver/capture/windows.js';
import { SAMPLE_RATE } from '../src/decoder/constants.js';

// Optional arguments are previous wasm.js loaders beside their kernels.wasm.
const decoders = [await loadDecoder()];
for (const path of process.argv.slice(2)) {
  const baseline = await import(pathToFileURL(resolve(path)));
  decoders.push(await baseline.loadDecoder());
}
console.log(cpus()[0].model, process.version, ['current', ...process.argv.slice(2)]);
console.log(
  'Five-run means: distinct verified packets per capture, process CPU ms/s, pilot search and equalization wall ms/s',
);
const stride = BLOCK_SAMPLES * WINDOW_BLOCKS;
const iq = syntheticIQ(stride * 8);
function measure(decoder, bytes) {
  decoder.api.decoder_reset();
  let eq = 0;
  const packets = [];
  const start = process.cpuUsage();
  for (let i = 0; i < bytes.length; i += 2 * stride) {
    const result = runDecoder(decoder, bytes.subarray(i, i + 2 * stride), {
      decode: true,
      live: true,
      resume: i > 0,
    });
    eq += result.timings['Pilot search and equalization'];
    packets.push(result.transport.bytes);
  }
  const { user, system } = process.cpuUsage(start);
  const seconds = bytes.length / (2 * SAMPLE_RATE);
  const ids = new Set();
  for (const bytes of packets) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    for (let k = 0; k < bytes.length; k += 188) {
      const id = view.getUint32(k + 4);
      if (!testPacket(id).every((v, i) => v === bytes[k + i])) throw new Error('Corrupt packet');
      ids.add(id);
    }
  }
  return { valid: ids.size, cpu: (user + system) / 1000 / seconds, eq: eq / seconds };
}
for (const d of decoders) measure(d, iq);
for (const [label, amp, echo, hz] of [
  ['clean'],
  ['weak', 0.32],
  ['edge', 0.31],
  ['low', 0.3],
  ['echo', 0.37, 0.45, 30],
  ['fast', 0.4, 0.45, 65],
]) {
  const rows = decoders.map(() => []);
  for (let n = 0; n < 5; n++) {
    const bytes = amp ? noisyIQ(iq, amp, 42 + n, echo, hz) : iq;
    for (let j = 0; j < decoders.length; j++) {
      const i = (n + j) % decoders.length;
      rows[i].push(measure(decoders[i], bytes));
    }
  }
  console.log(
    label,
    rows.map((r) =>
      Object.fromEntries(
        ['valid', 'cpu', 'eq'].map((k) => [
          k,
          Number((r.reduce((a, b) => a + b[k], 0) / r.length).toFixed(2)),
        ]),
      ),
    ),
  );
}
