import test from 'node:test';
import assert from 'node:assert/strict';
import { rsEncode, rsDecode, viterbi, PUNCTURE } from '../src/receiver/fec.js';
import { decodeTMCC, decodeTransport } from '../src/receiver/transport.js';
import { TMCC_H } from '../src/receiver/isdb-tables.js';

function setField(bits, start, length, value) {
  for (let i = 0; i < length; i++) bits[start + i] = (value >>> (length - 1 - i)) & 1;
}

// Builds a one-seg TMCC frame (QPSK 1/2, I=2, layer A partial reception) and solves
// B122-B203 so the shortened difference-set cyclic code parity check passes.
function tmccFrame({ systemId = 0, segmentType = 0 } = {}, sync = 0x35ee) {
  const frame = new Uint8Array(204);
  setField(frame, 1, 16, sync);
  setField(frame, 17, 3, segmentType);
  setField(frame, 20, 2, systemId);
  setField(frame, 22, 4, 0xf);
  frame[27] = 1;
  setField(frame, 28, 3, 1);
  setField(frame, 31, 3, 0);
  setField(frame, 34, 3, 2);
  setField(frame, 37, 4, 1);
  frame.fill(1, 41, 122);
  const matrix = Array.from({ length: 82 }, () => new Uint8Array(83));
  for (let row = 0; row < 82; row++) {
    for (let i = 0; i < 192; i++) {
      if (i + row < 89) continue;
      const bit = i + row - 89 + 20;
      if (bit < 122) matrix[row][82] ^= frame[bit] & TMCC_H[i];
      else matrix[row][bit - 122] ^= TMCC_H[i];
    }
  }
  const pivots = [];
  let pivotRow = 0;
  for (let column = 0; column < 82; column++) {
    const selected = matrix.findIndex((row, index) => index >= pivotRow && row[column]);
    assert.notEqual(selected, -1, 'TMCC parity matrix must have full rank');
    [matrix[pivotRow], matrix[selected]] = [matrix[selected], matrix[pivotRow]];
    for (let row = 0; row < 82; row++) {
      if (row === pivotRow || !matrix[row][column]) continue;
      for (let bit = column; bit <= 82; bit++) matrix[row][bit] ^= matrix[pivotRow][bit];
    }
    pivots[column] = pivotRow++;
  }
  for (let column = 0; column < 82; column++) frame[122 + column] = matrix[pivots[column]][82];
  return frame;
}

// DBPSK-encodes TMCC frames onto the four TMCC carriers of a Mode 3 centre segment.
function tmccCarriers(...frames) {
  const positions = [101, 131, 286, 349],
    symbols = 1 + 204 * frames.length,
    carriers = new Float32Array(symbols * 432 * 2);
  let polarity = 1;
  for (const position of positions) carriers[2 * position] = polarity;
  for (let symbol = 1; symbol < symbols; symbol++) {
    const offset = symbol - 1,
      bit = frames[Math.floor(offset / 204)][offset % 204];
    polarity *= bit ? -1 : 1;
    for (const position of positions) carriers[2 * (symbol * 432 + position)] = polarity;
  }
  return carriers;
}

const alternatingFrames = (options) => [tmccFrame(options, 0x35ee), tmccFrame(options, 0xca11)];

test('RS(204,188) corrects up to eight damaged bytes', () => {
  const source = Uint8Array.from({ length: 188 }, (_, i) => (i * 37 + 11) % 256);
  source[0] = 0x47;
  for (let errors = 0; errors <= 8; errors++) {
    const encoded = rsEncode(source);
    for (let i = 0; i < errors; i++) encoded[i * 23] ^= 123;
    const decoded = rsDecode(encoded);
    assert.ok(decoded);
    assert.deepEqual(decoded.data, source);
    assert.equal(decoded.corrected, errors);
  }
});
test('RS rejects an uncorrectable packet', () => {
  const encoded = rsEncode(new Uint8Array(188));
  for (let i = 0; i < 20; i++) encoded[i * 7] ^= i + 1;
  assert.equal(rsDecode(encoded), null);
});
test('no TMCC lock cannot produce transport bytes', () => {
  const result = decodeTransport(new Float32Array(864 * 210), { firstSpPhase: 0 });
  assert.equal(result.bytes.length, 0);
  assert.equal(result.tmccFrames, 0);
  assert.match(result.error, /TMCC/);
});

test('TMCC decodes parity-valid one-seg frames', () => {
  const result = decodeTMCC(tmccCarriers(...alternatingFrames()));
  assert.deepEqual(result.diagnostics, { candidates: 2, parityFailures: 0, invalidFields: 0 });
  assert.deepEqual(
    result.frames.map(({ sync, systemId, segmentType, modulation, rateIndex, interleave }) => ({
      sync,
      systemId,
      segmentType,
      modulation,
      rateIndex,
      interleave,
    })),
    [0x35ee, 0xca11].map((sync) => ({
      sync,
      systemId: 0,
      segmentType: 0,
      modulation: 1,
      rateIndex: 0,
      interleave: 2,
    })),
  );
});

test('a single TMCC frame is enough for lock', () => {
  const result = decodeTMCC(tmccCarriers(tmccFrame()));
  assert.equal(result.frames.length, 1);
});

test('TMCC parity failures are counted and rejected', () => {
  const frames = alternatingFrames();
  for (const frame of frames) frame[30] ^= 1;
  const result = decodeTMCC(tmccCarriers(...frames));
  assert.equal(result.frames.length, 0);
  assert.equal(result.diagnostics.parityFailures, 2);
});

test('undefined TMCC system identifiers and segment types are rejected', () => {
  for (const options of [{ systemId: 2 }, { systemId: 3 }, { segmentType: 1 }]) {
    const result = decodeTMCC(tmccCarriers(...alternatingFrames(options)));
    assert.equal(result.frames.length, 0);
    assert.equal(result.diagnostics.invalidFields, 2);
  }
});

test('non-television and differential TMCC frames are reported as unsupported', () => {
  for (const [options, message] of [
    [{ systemId: 1 }, /non-television/],
    [{ segmentType: 7 }, /differential/],
  ]) {
    const result = decodeTransport(tmccCarriers(...alternatingFrames(options)), {
      firstSpPhase: 0,
    });
    assert.equal(result.tmccFrames, 2);
    assert.equal(result.bytes.length, 0);
    assert.match(result.error, message);
  }
});

test('Viterbi restores punctured convolutional data at all five rates', () => {
  const parity = (value) => {
    let result = 0;
    for (; value; value >>>= 1) result ^= value & 1;
    return result;
  };
  const bits = Uint8Array.from({ length: 1024 }, (_, i) =>
    i < 1018 ? (((i * 31) ^ (i * i)) >>> 3) & 1 : 0,
  );
  const encoded = [];
  let register = 0;
  for (const bit of bits) {
    register = ((register << 1) | bit) & 127;
    encoded.push(parity(register & 0x4f), parity(register & 0x6d));
  }
  for (let rate = 0; rate < 5; rate++) {
    const pattern = PUNCTURE[rate];
    const soft = Float32Array.from(
      encoded.filter((_, i) => pattern[i % pattern.length]),
      (bit) => (bit ? -1 : 1),
    );
    const decoded = viterbi(soft, rate);
    assert.deepEqual(decoded, bits.subarray(0, decoded.length));
  }
});

function referenceViterbi(soft, rateIndex, phase) {
  const pattern = PUNCTURE[rateIndex],
    ones = pattern.reduce((a, b) => a + b, 0),
    steps = Math.floor(((soft.length / ones) * pattern.length) / 2),
    decisions = new Uint8Array(steps * 8),
    bits = new Uint8Array(steps),
    sa = new Int8Array(128),
    sb = new Int8Array(128);
  const parity = (value) => {
    let bit = 0;
    for (; value; value >>>= 1) bit ^= value & 1;
    return bit;
  };
  for (let i = 0; i < 128; i++) {
    sa[i] = 1 - 2 * parity(i & 0x4f);
    sb[i] = 1 - 2 * parity(i & 0x6d);
  }
  let old = new Float64Array(64),
    next = new Float64Array(64),
    input = 0,
    patternIndex = phase,
    used = 0;
  for (let t = 0; t < steps; t++) {
    const a = pattern[patternIndex++ % pattern.length] ? soft[input++] : 0,
      b = pattern[patternIndex++ % pattern.length] ? soft[input++] : 0;
    if (input > soft.length) break;
    let max = -Infinity;
    for (let state = 0; state < 64; state++) {
      const lo = state >>> 1,
        m0 = old[lo] + a * sa[state] + b * sb[state],
        m1 = old[lo + 32] + a * sa[state + 64] + b * sb[state + 64];
      if (m1 > m0) {
        next[state] = m1;
        decisions[t * 8 + (state >>> 3)] |= 1 << (state & 7);
      } else next[state] = m0;
      if (next[state] > max) max = next[state];
    }
    if (t % 256 === 0) for (let i = 0; i < 64; i++) next[i] -= max;
    [old, next] = [next, old];
    used++;
  }
  let state = 0;
  for (let i = 1; i < 64; i++) if (old[i] > old[state]) state = i;
  for (let t = used - 1; t >= 0; t--) {
    bits[t] = state & 1;
    state = (state >>> 1) | (((decisions[t * 8 + (state >>> 3)] >>> (state & 7)) & 1) << 5);
  }
  return bits.subarray(0, used);
}

test('packed Viterbi decisions match the original at every rate and puncture phase', () => {
  let seed = 42;
  for (let rate = 0; rate < 5; rate++) {
    for (let phase = 0; phase < PUNCTURE[rate].length; phase++) {
      for (const kind of ['random', 'ties']) {
        const soft = Float32Array.from({ length: 4097 }, () => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return kind === 'ties' ? (seed % 3) - 1 : (seed / 2 ** 32 - 0.5) * 4;
        });
        assert.deepEqual(viterbi(soft, rate, phase), referenceViterbi(soft, rate, phase));
      }
    }
  }
  assert.deepEqual(viterbi(new Float32Array()), new Uint8Array());
  assert.deepEqual(viterbi(new Float32Array(4096)), referenceViterbi(new Float32Array(4096), 1, 0));
});
