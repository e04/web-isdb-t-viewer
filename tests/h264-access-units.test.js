import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitH264AccessUnits } from '../src/media/h264-access-units.js';

test('five pictures in one PES become separate access units without losing bytes', () => {
  const data = Uint8Array.from([
    0,
    0,
    0,
    1,
    7,
    80,
    ...Array.from({ length: 5 }, (_, i) => [
      0,
      0,
      1,
      9,
      16,
      0,
      0,
      0,
      1,
      i === 0 ? 5 : 1,
      128 + i,
    ]).flat(),
  ]);
  const units = splitH264AccessUnits(data);
  assert.equal(units.length, 5);
  assert.deepEqual(Uint8Array.from(units.flatMap((unit) => Array.from(unit))), data);
});

test('single picture and missing AUD remain a single access unit', () => {
  for (const data of [
    new Uint8Array([0, 0, 1, 9, 16, 0, 0, 1, 1, 128]),
    new Uint8Array([0, 0, 1, 1, 128]),
  ]) {
    assert.equal(splitH264AccessUnits(data).length, 1);
  }
});
