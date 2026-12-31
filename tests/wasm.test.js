import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDecoder } from '../src/decoder/wasm.js';

test('WASM FFT isolates a complex tone at both supported sizes', async () => {
  const { api } = await loadDecoder();
  const base = Number(api.__heap_base);
  for (const size of [1024, 4096, 1024]) {
    const r = new Float64Array(api.memory.buffer, base, size);
    const q = new Float64Array(api.memory.buffer, base + size * 8, size);
    for (let i = 0; i < size; i++) {
      const phase = (2 * Math.PI * 17 * i) / size;
      r[i] = Math.cos(phase);
      q[i] = Math.sin(phase);
    }
    api.transform(r.byteOffset, q.byteOffset, size);
    for (let i = 0; i < size; i++) {
      assert.ok(Math.abs(r[i] - (i === 17 ? size : 0)) < 1e-8);
      assert.ok(Math.abs(q[i]) < 1e-8);
    }
  }
});
