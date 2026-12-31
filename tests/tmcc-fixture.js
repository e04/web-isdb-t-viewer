import { TMCC_H } from '../src/decoder/isdb-tables.js';

export function setField(bits, start, length, value) {
  for (let i = 0; i < length; i++) bits[start + i] = (value >>> (length - 1 - i)) & 1;
}

// Builds a one-seg TMCC frame (QPSK, I=2, layer A partial reception) and solves
// B122-B203 so the shortened difference-set cyclic code parity check passes.
export function tmccFrame({ systemId = 0, segmentType = 0, rateIndex = 0 } = {}, sync = 0x35ee) {
  const frame = new Uint8Array(204);
  setField(frame, 1, 16, sync);
  setField(frame, 17, 3, segmentType);
  setField(frame, 20, 2, systemId);
  setField(frame, 22, 4, 0xf);
  frame[27] = 1;
  setField(frame, 28, 3, 1);
  setField(frame, 31, 3, rateIndex);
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
    if (selected < 0) throw new Error('TMCC parity matrix must have full rank');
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
