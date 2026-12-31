import test from 'node:test';
import assert from 'node:assert/strict';
import { Receiver } from '../src/receiver/receiver.js';
import { IQReplay } from '../src/receiver/capture/iq-replay.js';
import { channels } from '../src/receiver/channels.js';
import { watchDisconnect } from '../src/radio/device.js';
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('only the newest configuration tunes after an obsolete open completes', async () => {
  const opened = Promise.withResolvers();
  const first = new IQReplay(new Uint8Array());
  first.open = () => opened.promise;
  const second = new IQReplay(new Uint8Array());
  const tuned = [];
  second.setCenterFrequency = async (hz) => {
    tuned.push(hz);
    return hz;
  };
  const devices = [first, second];
  const receiver = new Receiver(() => {}, { select: async () => devices.shift() });
  const old = receiver.request({ channel: 20, gain: 'auto' });
  await tick();
  const mid = receiver.configure({ channel: 21 });
  const latest = receiver.configure({ gain: 'adaptive', channel: 27 });
  opened.resolve();
  await Promise.all([old, mid, latest]);
  await tick();
  assert.ok(first.closed);
  assert.deepEqual(tuned, [channels.find((c) => c.channel === 27).center + 400000]);
  assert.equal(receiver.state.phase, 'Receiving');
  assert.equal(receiver.state.activeGain, 29.7);
  await receiver.stop();
  assert.ok(second.closed);
});

test('stop during a gain change cancels tuning and queued restart', async () => {
  const gain = Promise.withResolvers();
  let opens = 0;
  const device = new IQReplay(new Uint8Array());
  device.setGain = () => gain.promise;
  const receiver = new Receiver(() => {}, {
    select: async () => {
      opens++;
      return device;
    },
  });
  await receiver.request({ channel: 27, gain: 25 });
  assert.equal(receiver.state.phase, 'Tuning');
  const pending = receiver.configure({ gain: 30 });
  await receiver.stop();
  gain.resolve();
  await pending;
  await tick();
  assert.equal(opens, 1);
  assert.equal(device.rate, undefined);
  assert.equal(receiver.state.phase, 'Disconnected');
});

test('disconnect listener filters unrelated devices and removes itself', () => {
  const usb = new EventTarget(),
    device = {};
  let count = 0;
  const remove = watchDisconnect({ _usbDevice: { _device: device } }, () => count++, usb);
  const unplug = (d) => usb.dispatchEvent(Object.assign(new Event('disconnect'), { device: d }));
  unplug({});
  unplug(device);
  remove();
  unplug(device);
  assert.equal(count, 1);
});

test('a stopped session can be mounted again and disconnects exactly once per device', async () => {
  const devices = [];
  const receiver = new Receiver(() => {}, {
    select: async () => {
      const device = new IQReplay(new Uint8Array());
      devices.push(device);
      return device;
    },
  });
  for (const gain of ['auto', 20.7]) {
    await receiver.request({ channel: 27, gain });
    await tick();
    assert.equal(receiver.state.activeGain, gain === 'auto' ? null : gain);
    const stream = receiver.state.stream;
    await Promise.all([receiver.stop(), receiver.stop()]);
    assert.equal(stream.closed, true);
    assert.equal(receiver.state.connected, false);
  }
  assert.equal(devices.length, 2);
  assert.ok(devices.every((device) => device.closed));
});
