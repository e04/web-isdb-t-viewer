import { crc32Mpeg } from '../src/transport/program-association.js';
export function pmtPackets(descriptors = 0) {
  const length = 18 + descriptors;
  const pmt = Uint8Array.from([
    2,
    0xb0 | (length >>> 8),
    length & 255,
    0,
    42,
    0xc1,
    0,
    0,
    0xe1,
    1,
    0xf0,
    0,
    0x1b,
    0xe1,
    1,
    0xf0 | (descriptors >>> 8),
    descriptors & 255,
    ...Array.from({ length: descriptors }, () => 0),
  ]);
  const section = new Uint8Array(pmt.length + 4);
  section.set(pmt);
  new DataView(section.buffer).setUint32(pmt.length, crc32Mpeg(pmt));
  const out = [];
  let pos = 0;
  while (pos < section.length) {
    const packet = new Uint8Array(188).fill(255),
      first = pos === 0,
      offset = first ? 5 : 4;
    packet.set([0x47, first ? 0x5f : 0x1f, 0xc8, 0x10 | out.length]);
    if (first) packet[4] = 0;
    packet.set(section.subarray(pos, pos + 188 - offset), offset);
    pos += 188 - offset;
    out.push(packet);
  }
  return out;
}
