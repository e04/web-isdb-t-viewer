// The instance owns one stream. Views are valid only until the next plan().
export async function loadDecoder() {
  const url = new URL('./kernels.wasm', import.meta.url);
  try {
    let bytes;
    if (url.protocol === 'file:' && typeof process !== 'undefined')
      bytes = process.getBuiltinModule('fs').readFileSync(url);
    else {
      const response = await fetch(url);
      if (!response.ok) throw new Error('HTTP ' + response.status);
      bytes = await response.arrayBuffer();
    }
    let onStage;
    const { instance } = await WebAssembly.instantiate(bytes, {
      env: { progress: (...args) => onStage(...args) },
    });
    const api = instance.exports;
    api._initialize();
    const { memory } = api;
    const ints = (ptr, count) => new Int32Array(memory.buffer, ptr, count);
    const doubles = (ptr, count) => new Float64Array(memory.buffer, ptr, count);
    const plot = (ptr, count) => new Float32Array(memory.buffer, ptr, count).slice();
    api.decoder_init();
    function input(iq) {
      const end = api.plan(iq.length / 2);
      if (!end) throw new Error('Invalid IQ window size');
      if (end > memory.buffer.byteLength)
        memory.grow(Math.ceil((end - memory.buffer.byteLength) / 65536));
      new Uint8Array(memory.buffer, api.input_buffer(), iq.length).set(iq);
    }
    function decode(stage, ...args) {
      onStage = stage;
      try {
        return ints(api.decode(...args), 8);
      } finally {
        onStage = null;
      }
    }
    return { api, ints, doubles, plot, input, decode };
  } catch (error) {
    throw new Error('WASM SIMD decoder initialization failed: ' + error.message, { cause: error });
  }
}
