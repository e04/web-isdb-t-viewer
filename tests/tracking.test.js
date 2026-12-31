import test from 'node:test';
import assert from 'node:assert/strict';
import { GainController } from '../src/receiver/runtime/gain-controller.js';

test('adaptive gain backs off after degradation, holds, and responds immediately to clipping', () => {
  const controller = new GainController();
  const m = { pilotCoherence: 0.55, cpCorrelation: 0.3, merDb: 5, clippedPercent: 0 };
  assert.equal(controller.observe(m), null);
  assert.equal(controller.observe(m), 32.8);
  const poor = { ...m, pilotCoherence: 0.4 };
  assert.equal(controller.observe(poor), null);
  assert.equal(controller.observe(poor), 29.7);
  for (let i = 0; i < 8; i++) assert.equal(controller.observe(m), null);
  assert.equal(controller.observe({ ...m, clippedPercent: 0.1 }), 25.4);
  for (let i = 0; i < 30; i++) controller.observe({ ...m, clippedPercent: 1 });
  assert.equal(controller.gain, 0);
});

test('adaptive gain holds at maximum gain on weak signal without clipping', () => {
  const controller = new GainController();
  const weak = { pilotCoherence: 0.25, cpCorrelation: 0.15, merDb: 2, clippedPercent: 0 };
  for (let i = 0; i < 40; i++) controller.observe(weak);
  assert.equal(controller.gain, 49.6);
  for (let i = 0; i < 30; i++) assert.equal(controller.observe(weak), null);
  assert.equal(controller.gain, 49.6);
  assert.equal(controller.observe({ ...weak, clippedPercent: 0.1 }), 48);
});
