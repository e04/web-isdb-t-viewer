import { pmtPackets } from './ts-fixtures.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { TransportJoiner } from '../src/transport/joiner.js';
import { TransportPipeline } from '../src/transport/pipeline.js';
import { LiveTransport } from '../src/media/live-transport.js';
import { crc32Mpeg, parsePmtSection, PsiSectionAssembler } from '../src/transport/psi.js';
const packets = (from, count) => {
  const bytes = new Uint8Array(count * 188);
  for (let i = 0; i < count; i++) {
    const at = i * 188,
      id = from + i;
    bytes.set([0x47, 0x01, 0, 0x10 | (id & 15)], at);
    new DataView(bytes.buffer).setUint32(at + 4, id);
  }
  return bytes;
};
test('overlapping capture windows deliver each packet exactly once', () => {
  const joiner = new TransportJoiner();
  const first = joiner.push(packets(0, 100));
  const second = joiner.push(packets(50, 100));
  const third = joiner.push(packets(100, 100));
  assert.equal(second.overlap, 50);
  assert.equal(second.discontinuity, false);
  assert.deepEqual(
    new Uint8Array(Buffer.concat([first.bytes, second.bytes, third.bytes])),
    packets(0, 200),
  );
});
test('continuity counter wrap is not treated as matching content', () => {
  const joiner = new TransportJoiner();
  joiner.push(packets(0, 64));
  const next = joiner.push(packets(1024, 64));
  assert.equal(next.discontinuity, true);
  assert.equal(next.overlap, 0);
});
test('overlap can be recovered despite missing RS-rejected packets', () => {
  const joiner = new TransportJoiner();
  joiner.push(packets(0, 100));
  const bytes = Buffer.concat([packets(50, 10), packets(61, 89)]);
  const next = joiner.push(bytes);
  assert.equal(next.discontinuity, false);
  assert.deepEqual(new Uint8Array(next.bytes), packets(100, 50));
});
test('a late subscriber receives queued transport and closed sessions release it', () => {
  const source = new LiveTransport(),
    received = [];
  source.write(packets(0, 3));
  const unsubscribe = source.subscribe((bytes) => received.push(bytes));
  source.write(packets(3, 2));
  unsubscribe();
  source.write(packets(5, 1));
  source.close();
  source.write(packets(6, 1));
  assert.equal(received.length, 2);
  assert.equal(source.queue.length, 0);
});
test('MPEG CRC matches its published check value', () => {
  assert.equal(crc32Mpeg(new TextEncoder().encode('123456789')), 0x0376e6e7);
});
test('one-seg PMT is discovered without synthesizing a PAT or copying transport bytes', () => {
  const pipeline = new TransportPipeline(),
    pmt = pmtPackets()[0];
  const result = pipeline.push(pmt);
  assert.deepEqual(pipeline.program, { pid: 0x1fc8, number: 42 });
  assert.equal(result.servicePid, 0x1fc8);
  assert.equal(result.playable.length, 188);
  assert.deepEqual(result.playable, pmt);
});
test('PMT sections split over packets and writes are assembled before selection', () => {
  const assembler = new PsiSectionAssembler(),
    [first, second] = pmtPackets(200);
  const parsed = [];
  assembler.pushPacket(first, (_pid, section) => parsed.push(parsePmtSection(section)));
  assert.equal(parsed.length, 0);
  assembler.pushPacket(second, (_pid, section) => parsed.push(parsePmtSection(section)));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].programNumber, 42);
  assert.equal(parsed[0].videoPid, 0x101);
});
test('corrupt PMT is rejected rather than inventing a service', () => {
  const pipeline = new TransportPipeline(),
    pmt = pmtPackets()[0];
  pmt[10] ^= 4;
  assert.equal(pipeline.push(pmt).playable.length, 0);
  assert.equal(pipeline.program, null);
});

test('overflow refuses the incoming bytes without retaining them', () => {
  const stream = new LiveTransport();
  assert.equal(stream.write(new Uint8Array(2 * 1024 * 1024)), true);
  assert.equal(stream.write(new Uint8Array(188)), false);
  assert.equal(stream.size, 2 * 1024 * 1024);
  assert.equal(stream.queue.length, 1);
});

test('discontinuity discards partial PMT sections and accepts a fresh PMT', () => {
  const pipeline = new TransportPipeline();
  const [start, end] = pmtPackets(200);
  assert.equal(pipeline.push(start).playable.length, 0);
  const gap = pipeline.push(end);
  assert.equal(gap.discontinuity, true);
  assert.equal(gap.playable.length, 0);
  const result = pipeline.push(pmtPackets()[0]);
  assert.equal(result.programInformation.serviceId, 42);
  assert.equal(result.playable.length, 188);
});

test('tail burst loss trims already-delivered overlap while signaling discontinuity', () => {
  const joiner = new TransportJoiner();
  joiner.push(packets(0, 100));
  // Overlap matches 50..59, then 40 tail packets (60..99) were lost in the new window.
  const next = joiner.push(Buffer.concat([packets(50, 10), packets(100, 20)]));
  assert.equal(next.discontinuity, true);
  assert.equal(next.overlap, 10);
  assert.deepEqual(new Uint8Array(next.bytes), packets(100, 20));
});
