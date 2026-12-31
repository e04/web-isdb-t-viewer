import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { aacPceConfig } from '../src/media/aac-pce.js';
import { splitH264AccessUnits } from '../src/media/h264-access-units.js';
import * as psiModule from '../src/transport/psi.js';

const { crc32Mpeg } = psiModule;

function makePAT(program, pmtPid, continuity = 0) {
  const packet = new Uint8Array(188).fill(0xff);
  packet.set([0x47, 0x40, 0, 0x10 | (continuity & 15), 0]);
  const section = Uint8Array.from([
    0,
    0xb0,
    13,
    0,
    1,
    0xc1,
    0,
    0,
    program >>> 8,
    program & 255,
    0xe0 | (pmtPid >>> 8),
    pmtPid & 255,
  ]);
  packet.set(section, 5);
  new DataView(packet.buffer).setUint32(17, crc32Mpeg(section));
  return packet;
}

function loadTsDemuxer() {
  const compiled = ts.transpileModule(
    readFileSync(new URL('../src/media/ts-demuxer.ts', import.meta.url), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    },
  ).outputText;
  const exports = {};
  const deps = {
    './aac-pce.js': { aacPceConfig },
    './h264-access-units.js': { splitH264AccessUnits },
    '../transport/psi.js': psiModule,
  };
  vm.runInNewContext(compiled, {
    exports,
    require: (id) => {
      if (!(id in deps)) throw new Error(`Unexpected require: ${id}`);
      return deps[id];
    },
    Uint8Array,
    DataView,
    Map,
    Math,
    Error,
    String,
    Boolean,
  });
  return exports;
}

const { TsDemuxer, parseSps } = loadTsDemuxer();

function packBits(bitString) {
  const padded = bitString.padEnd(Math.ceil(bitString.length / 8) * 8, '0');
  const out = new Uint8Array(padded.length / 8);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(padded.slice(i * 8, i * 8 + 8), 2);
  }
  return out;
}

function ue(val) {
  const code = val + 1;
  const bits = code.toString(2);
  return '0'.repeat(bits.length - 1) + bits;
}

// Build a Baseline Profile (0x42, 0xe0, 0x0d) 320x180 SPS with 14.985fps VUI timing.
function makeOneSegSpsNal() {
  const bitStr =
    ue(0) + // seq_parameter_set_id
    ue(0) + // log2_max_frame_num_minus4
    ue(0) + // pic_order_cnt_type
    ue(0) + // log2_max_pic_order_cnt_lsb_minus4
    ue(1) + // max_num_ref_frames
    '0' + // gaps_in_frame_num_value_allowed_flag
    ue(19) + // pic_width_in_mbs_minus1 -> 20 * 16 = 320
    ue(11) + // pic_height_in_map_units_minus1 -> 12 * 16 = 192
    '1' + // frame_mbs_only_flag
    '1' + // direct_8x8_inference_flag
    '1' + // frame_cropping_flag
    ue(0) + // crop_left
    ue(0) + // crop_right
    ue(0) + // crop_top
    ue(6) + // crop_bottom -> 192 - 6*2 = 180
    '1' + // vui_parameters_present_flag
    '0' + // aspect_ratio_info_present_flag
    '0' + // overscan_info_present_flag
    '0' + // video_signal_type_present_flag
    '0' + // chroma_loc_info_present_flag
    '1' + // timing_info_present_flag
    (1001).toString(2).padStart(32, '0') + // num_units_in_tick
    (30000).toString(2).padStart(32, '0') + // time_scale
    '1'; // fixed_frame_rate_flag
  const body = packBits(bitStr);
  return Uint8Array.from([0x67, 0x42, 0xe0, 0x0d, ...body]);
}

function makePmtPacket(pmtPid, videoPid, audioPid, cc = 0, program = 1) {
  const streams = [
    0x1b,
    0xe0 | (videoPid >>> 8),
    videoPid & 0xff,
    0xf0,
    0,
    0x0f,
    0xe0 | (audioPid >>> 8),
    audioPid & 0xff,
    0xf0,
    0,
  ];
  const sectionLength = 9 + streams.length + 4;
  const body = Uint8Array.from([
    2,
    0xb0 | (sectionLength >>> 8),
    sectionLength & 0xff,
    program >>> 8,
    program & 255,
    0xc1,
    0,
    0,
    0xe0 | (videoPid >>> 8),
    videoPid & 0xff,
    0xf0,
    0,
    ...streams,
  ]);
  const section = new Uint8Array(body.length + 4);
  section.set(body);
  new DataView(section.buffer).setUint32(body.length, crc32Mpeg(body));
  const packet = new Uint8Array(188).fill(0xff);
  packet.set([0x47, 0x40 | (pmtPid >>> 8), pmtPid & 0xff, 0x10 | (cc & 15), 0]);
  packet.set(section, 5);
  return packet;
}

function encodePts(pts90k) {
  const p = BigInt(pts90k) & 0x1ffffffffn;
  return [
    Number(0x21n | (((p >> 30n) & 0x07n) << 1n)),
    Number((p >> 22n) & 0xffn),
    Number(0x01n | (((p >> 15n) & 0x7fn) << 1n)),
    Number((p >> 7n) & 0xffn),
    Number(0x01n | ((p & 0x7fn) << 1n)),
  ];
}

function makePes(streamId, pts90k, payload, unspecifiedLength = false) {
  const headerDataLen = 5;
  const totalLen = unspecifiedLength ? 0 : 3 + headerDataLen + payload.length;
  return Uint8Array.from([
    0,
    0,
    1,
    streamId,
    (totalLen >>> 8) & 0xff,
    totalLen & 0xff,
    0x80,
    0x80, // PTS only
    headerDataLen,
    ...encodePts(pts90k),
    ...payload,
  ]);
}

function packetizePes(pid, pes, ccStart = 0) {
  const packets = [];
  let offset = 0;
  let cc = ccStart;
  while (offset < pes.length) {
    const first = offset === 0;
    const remaining = pes.length - offset;
    const packet = new Uint8Array(188).fill(0xff);
    if (remaining >= 184) {
      packet.set([0x47, (first ? 0x40 : 0) | (pid >>> 8), pid & 0xff, 0x10 | (cc & 15)]);
      packet.set(pes.subarray(offset, offset + 184), 4);
      offset += 184;
    } else {
      const stuffing = 184 - remaining;
      packet.set([0x47, (first ? 0x40 : 0) | (pid >>> 8), pid & 0xff, 0x30 | (cc & 15)]);
      packet[4] = stuffing - 1;
      if (stuffing > 1) packet[5] = 0x00;
      packet.set(pes.subarray(offset), 4 + stuffing);
      offset = pes.length;
    }
    cc = (cc + 1) & 15;
    packets.push(packet);
  }
  return { packets, nextCc: cc };
}

function makeAdtsFrame(rawPayload, freqIndex = 6, channelConfig = 2) {
  const frameLen = 7 + rawPayload.length;
  const header = Uint8Array.from([
    0xff,
    0xf1, // MPEG-4, Layer 0, no CRC
    ((2 - 1) << 6) | (freqIndex << 2) | (channelConfig >>> 2),
    ((channelConfig & 3) << 6) | ((frameLen >>> 11) & 3),
    (frameLen >>> 3) & 0xff,
    ((frameLen & 7) << 5) | 0x1f,
    0xfc,
  ]);
  const out = new Uint8Array(frameLen);
  out.set(header);
  out.set(rawPayload, 7);
  return out;
}

function concat(arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const a of arrays) {
    out.set(a, pos);
    pos += a.length;
  }
  return out;
}

test('parseSps extracts codec string, coded dimensions, and one-seg VUI frame duration', () => {
  const parsed = parseSps(makeOneSegSpsNal());
  assert.ok(parsed);
  assert.equal(parsed.codec, 'avc1.42e00d');
  assert.equal(parsed.codedWidth, 320);
  assert.equal(parsed.codedHeight, 180);
  assert.equal(parsed.frameDuration90k, 6006);
});

test('TsDemuxer splits multi-AU one-seg H.264 PES and extracts ADTS AAC', () => {
  const videoUnits = [];
  const audioUnits = [];
  const demuxer = new TsDemuxer({
    onVideo: (u) => videoUnits.push(u),
    onAudio: (u) => audioUnits.push(u),
  });

  const sps = makeOneSegSpsNal();
  const pps = Uint8Array.from([0x68, 0xce, 0x38, 0x80]);

  // 3 Access Units inside one unspecified-length video PES (IDR + 2 P-frames)
  const videoPayload = concat([
    Uint8Array.from([0, 0, 0, 1, 9, 0x10, 0, 0, 0, 1]),
    sps,
    Uint8Array.from([0, 0, 0, 1]),
    pps,
    Uint8Array.from([0, 0, 0, 1, 0x65, 0x88, 0x84]),
    Uint8Array.from([0, 0, 1, 9, 0x30, 0, 0, 0, 1, 0x41, 0x9a, 0x01]),
    Uint8Array.from([0, 0, 1, 9, 0x30, 0, 0, 0, 1, 0x41, 0x9a, 0x02]),
  ]);

  const v1 = packetizePes(0x101, makePes(0xe0, 90000, videoPayload, true), 0);
  // Second video PES triggers flush of the first unspecified-length video PES
  const v2 = packetizePes(
    0x101,
    makePes(0xe0, 108018, Uint8Array.from([0, 0, 0, 1, 0x65, 0x88, 0x99]), true),
    v1.nextCc,
  );

  // Two ADTS AAC frames in one audio PES (24 kHz stereo)
  const aacRaw1 = Uint8Array.from([0x21, 0x10, 0x04, 0x60]);
  const aacRaw2 = Uint8Array.from([0x21, 0x10, 0x04, 0x61]);
  const audioPes = makePes(
    0xc0,
    90000,
    concat([makeAdtsFrame(aacRaw1, 6, 2), makeAdtsFrame(aacRaw2, 6, 2)]),
    false,
  );
  const a1 = packetizePes(0x102, audioPes, 0);

  const stream = concat([
    makePAT(1, 0x1fc8, 0),
    makePmtPacket(0x1fc8, 0x101, 0x102, 0),
    ...v1.packets,
    ...v2.packets,
    ...a1.packets,
  ]);

  // Feed in arbitrary unaligned chunks to verify stream reassembly
  demuxer.push(stream.subarray(0, 200));
  demuxer.push(stream.subarray(200));

  assert.equal(videoUnits.length, 3);
  assert.equal(videoUnits[0].keyframe, true);
  assert.equal(videoUnits[1].keyframe, false);
  assert.equal(videoUnits[2].keyframe, false);
  assert.equal(videoUnits[0].codec, 'avc1.42e00d');
  assert.equal(videoUnits[0].codedWidth, 320);
  assert.equal(videoUnits[0].codedHeight, 180);
  assert.equal(videoUnits[0].timestampUs, 1_000_000);
  assert.equal(videoUnits[1].timestampUs, Math.round((96006 * 1_000_000) / 90000));
  assert.equal(videoUnits[2].timestampUs, Math.round((102012 * 1_000_000) / 90000));

  assert.equal(audioUnits.length, 2);
  assert.equal(audioUnits[0].codec, 'mp4a.40.2');
  assert.equal(audioUnits[0].sampleRate, 24000);
  assert.equal(audioUnits[0].numberOfChannels, 2);
  assert.deepEqual(Array.from(audioUnits[0].description), [0x13, 0x10]);
  assert.deepEqual(Array.from(audioUnits[0].data), Array.from(aacRaw1));
  assert.deepEqual(Array.from(audioUnits[1].data), Array.from(aacRaw2));
  assert.equal(audioUnits[0].timestampUs, 1_000_000);
  assert.equal(audioUnits[1].timestampUs, Math.round(1_000_000 + (1024 * 1_000_000) / 24000));
});

test('TsDemuxer drops broken PES on continuity gap and notifies discontinuity', () => {
  const videoUnits = [];
  let discontinuities = 0;
  const demuxer = new TsDemuxer({
    onVideo: (u) => videoUnits.push(u),
    onAudio: () => {},
    onVideoDiscontinuity: () => discontinuities++,
  });

  const sps = makeOneSegSpsNal();
  const pps = Uint8Array.from([0x68, 0xce, 0x38, 0x80]);
  const bigIdr = concat([
    Uint8Array.from([0, 0, 0, 1]),
    sps,
    Uint8Array.from([0, 0, 0, 1]),
    pps,
    Uint8Array.from([0, 0, 0, 1, 0x65]),
    new Uint8Array(250).fill(0xaa),
  ]);

  const broken = packetizePes(0x101, makePes(0xe0, 90000, bigIdr, true), 0);
  assert.equal(broken.packets.length, 2);

  // Skip packet 1 and jump cc to 5 on next PES -> continuity gap
  const clean = packetizePes(0x101, makePes(0xe0, 108000, bigIdr, true), 5);
  const flush = packetizePes(
    0x101,
    makePes(0xe0, 126000, Uint8Array.from([0, 0, 0, 1, 0x41, 0x01]), true),
    clean.nextCc,
  );

  demuxer.push(
    concat([
      makePAT(1, 0x1fc8, 0),
      makePmtPacket(0x1fc8, 0x101, 0x102, 0),
      broken.packets[0],
      ...clean.packets,
      ...flush.packets,
    ]),
  );

  assert.equal(discontinuities, 1);
  // Only the clean PES after the gap should be emitted
  assert.equal(videoUnits.length, 1);
  assert.equal(videoUnits[0].timestampUs, 1_200_000);
});

function makeMultiAudioPmtPacket(pmtPid, videoPid, audioEntries, cc = 0) {
  const streams = [0x1b, 0xe0 | (videoPid >>> 8), videoPid & 0xff, 0xf0, 0];
  for (const entry of audioEntries) {
    const desc = [];
    if (entry.componentTag !== undefined) {
      desc.push(0x52, 1, entry.componentTag);
    }
    if (entry.language) {
      desc.push(
        0x0a,
        4,
        entry.language.charCodeAt(0),
        entry.language.charCodeAt(1),
        entry.language.charCodeAt(2),
        0,
      );
    }
    streams.push(
      0x0f,
      0xe0 | (entry.pid >>> 8),
      entry.pid & 0xff,
      0xf0 | ((desc.length >>> 8) & 0x0f),
      desc.length & 0xff,
      ...desc,
    );
  }
  const sectionLength = 9 + streams.length + 4;
  const body = Uint8Array.from([
    2,
    0xb0 | (sectionLength >>> 8),
    sectionLength & 0xff,
    0,
    1,
    0xc1,
    0,
    0,
    0xe0 | (videoPid >>> 8),
    videoPid & 0xff,
    0xf0,
    0,
    ...streams,
  ]);
  const section = new Uint8Array(body.length + 4);
  section.set(body);
  new DataView(section.buffer).setUint32(body.length, crc32Mpeg(body));
  const packet = new Uint8Array(188).fill(0xff);
  packet.set([0x47, 0x40 | (pmtPid >>> 8), pmtPid & 0xff, 0x10 | (cc & 15), 0]);
  packet.set(section, 5);
  return packet;
}

test('TsDemuxer exposes multiple audio tracks and switches active audio PID', () => {
  const audioUnits = [];
  const trackEvents = [];
  const demuxer = new TsDemuxer({
    onVideo: () => {},
    onAudio: (u) => audioUnits.push(u),
    onAudioTracks: (tracks, activePid) => trackEvents.push({ tracks, activePid }),
  });

  const pmt = makeMultiAudioPmtPacket(0x1fc8, 0x101, [
    { pid: 0x102, componentTag: 0x10, language: 'jpn' },
    { pid: 0x103, componentTag: 0x11, language: 'eng' },
  ]);

  const rawMain = Uint8Array.from([0x21, 0x10, 0xaa, 0x01]);
  const rawSub = Uint8Array.from([0x21, 0x10, 0xbb, 0x02]);
  const aMain = packetizePes(0x102, makePes(0xc0, 90000, makeAdtsFrame(rawMain, 6, 2), false), 0);
  const aSub = packetizePes(0x103, makePes(0xc0, 90000, makeAdtsFrame(rawSub, 6, 2), false), 0);

  demuxer.push(concat([makePAT(1, 0x1fc8, 0), pmt, ...aMain.packets, ...aSub.packets]));

  assert.equal(trackEvents.length, 1);
  assert.equal(trackEvents[0].activePid, 0x102);
  assert.deepEqual(
    Array.from(trackEvents[0].tracks, (t) => ({
      pid: t.pid,
      componentTag: t.componentTag,
      language: t.language,
    })),
    [
      { pid: 0x102, componentTag: 0x10, language: 'jpn' },
      { pid: 0x103, componentTag: 0x11, language: 'eng' },
    ],
  );
  assert.equal(audioUnits.length, 1);
  assert.deepEqual(Array.from(audioUnits[0].data), Array.from(rawMain));
  assert.equal(audioUnits[0].dualMono, false);

  assert.equal(demuxer.selectAudioPid(0x103), true);
  assert.equal(trackEvents.length, 2);
  assert.equal(trackEvents[1].activePid, 0x103);

  const aSub2 = packetizePes(0x103, makePes(0xc0, 93840, makeAdtsFrame(rawSub, 6, 2), false), 1);
  demuxer.push(concat(aSub2.packets));
  assert.equal(audioUnits.length, 2);
  assert.deepEqual(Array.from(audioUnits[1].data), Array.from(rawSub));
});

test('TsDemuxer flags dual-mono PCE AAC frames', () => {
  const audioUnits = [];
  const demuxer = new TsDemuxer({
    onVideo: () => {},
    onAudio: (u) => audioUnits.push(u),
  });

  // PCE with two front SCEs (dual mono), 24 kHz LC core
  const pceBits =
    '101' +
    '0000' +
    '01' +
    '0110' +
    '0010' +
    '0000' +
    '0000' +
    '00' +
    '000' +
    '0000' +
    '0' +
    '0' +
    '0' +
    '00000' +
    '00001';
  const pceFrame = concat([packBits(pceBits), Uint8Array.from([0])]);
  const a1 = packetizePes(0x102, makePes(0xc0, 90000, makeAdtsFrame(pceFrame, 6, 0), false), 0);

  demuxer.push(
    concat([makePAT(1, 0x1fc8, 0), makePmtPacket(0x1fc8, 0x101, 0x102, 0), ...a1.packets]),
  );

  assert.equal(audioUnits.length, 1);
  assert.equal(audioUnits[0].numberOfChannels, 2);
  assert.equal(audioUnits[0].dualMono, true);
});

function makePmtWithCaptionsPacket(pmtPid, videoPid, audioPid, privateStreams, cc = 0) {
  const streams = [
    0x1b,
    0xe0 | (videoPid >>> 8),
    videoPid & 0xff,
    0xf0,
    0,
    0x0f,
    0xe0 | (audioPid >>> 8),
    audioPid & 0xff,
    0xf0,
    0,
  ];
  for (const stream of privateStreams) {
    const desc = stream.componentTag !== undefined ? [0x52, 1, stream.componentTag] : [];
    streams.push(
      0x06,
      0xe0 | (stream.pid >>> 8),
      stream.pid & 0xff,
      0xf0 | (desc.length >>> 8),
      desc.length & 0xff,
      ...desc,
    );
  }
  const sectionLength = 9 + streams.length + 4;
  const body = Uint8Array.from([
    2,
    0xb0 | (sectionLength >>> 8),
    sectionLength & 0xff,
    0,
    1,
    0xc1,
    0,
    0,
    0xe0 | (videoPid >>> 8),
    videoPid & 0xff,
    0xf0,
    0,
    ...streams,
  ]);
  const section = new Uint8Array(body.length + 4);
  section.set(body);
  new DataView(section.buffer).setUint32(body.length, crc32Mpeg(body));
  const packet = new Uint8Array(188).fill(0xff);
  packet.set([0x47, 0x40 | (pmtPid >>> 8), pmtPid & 0xff, 0x10 | (cc & 15), 0]);
  packet.set(section, 5);
  return packet;
}

function makePesNoPts(streamId, payload) {
  const pesLength = 3 + payload.length;
  const pes = new Uint8Array(9 + payload.length);
  pes[0] = 0;
  pes[1] = 0;
  pes[2] = 1;
  pes[3] = streamId;
  pes[4] = (pesLength >>> 8) & 0xff;
  pes[5] = pesLength & 0xff;
  pes[6] = 0x80;
  pes[7] = 0x00; // no PTS/DTS
  pes[8] = 0;
  pes.set(payload, 9);
  return pes;
}

test('TsDemuxer extracts one-seg caption (0x87) and superimpose (0x88) PES without disrupting A/V', () => {
  const captions = [];
  let videoDiscontinuities = 0;
  let audioDiscontinuities = 0;
  const demuxer = new TsDemuxer({
    onVideo: () => {},
    onAudio: () => {},
    onCaption: (packet) => captions.push(packet),
    onVideoDiscontinuity: () => {
      videoDiscontinuities++;
    },
    onAudioDiscontinuity: () => {
      audioDiscontinuities++;
    },
  });

  const pmt = makePmtWithCaptionsPacket(0x1fc8, 0x101, 0x102, [
    { pid: 0x130, componentTag: 0x87 },
    { pid: 0x138, componentTag: 0x88 },
  ]);

  // Independent PES payloads (data_identifier 0x80 caption, 0x81 superimpose)
  const captionPayload = Uint8Array.from([0x80, 0xff, 0xf0, 0x00, 0x01, 0x02]);
  const superPayload = Uint8Array.from([0x81, 0xff, 0xf0, 0x03, 0x04, 0x05]);

  // Establish reference PTS via an audio packet at 90000 (1.0s)
  const audioPkts = packetizePes(
    0x102,
    makePes(0xc0, 90000, makeAdtsFrame(Uint8Array.from([0x21, 0x10, 0xaa]), 6, 2), false),
    0,
  );
  const capPkts = packetizePes(0x130, makePes(0xbd, 180000, captionPayload, false), 0);
  // Superimpose without PTS falls back to reference PTS (1.0s)
  const superPkts = packetizePes(0x138, makePesNoPts(0xbf, superPayload), 0);

  demuxer.push(
    concat([
      makePAT(1, 0x1fc8, 0),
      pmt,
      ...audioPkts.packets,
      ...capPkts.packets,
      ...superPkts.packets,
    ]),
  );

  assert.equal(captions.length, 2);
  assert.equal(captions[0].kind, 'caption');
  assert.equal(captions[0].oneSeg, true);
  assert.equal(captions[1].oneSeg, true);
  assert.equal(captions[0].ptsUs, 2_000_000);
  assert.equal(captions[0].dtsUs, 2_000_000);
  assert.deepEqual(Array.from(captions[0].data), Array.from(captionPayload));

  assert.equal(captions[1].kind, 'super');
  assert.equal(captions[1].ptsUs, 1_000_000);
  assert.deepEqual(Array.from(captions[1].data), Array.from(superPayload));

  // Continuity gap on caption PID should recover cleanly on next PUSI without flagging A/V discontinuity.
  const capAfterGap = packetizePes(0x130, makePes(0xbd, 270000, captionPayload, false), 5);
  demuxer.push(concat(capAfterGap.packets));
  assert.equal(captions.length, 3);
  assert.equal(captions[2].ptsUs, 3_000_000);
  assert.equal(videoDiscontinuities, 0);
  assert.equal(audioDiscontinuities, 0);
});

test('TsDemuxer also recognizes full-seg caption (0x30) and superimpose (0x38) component tags', () => {
  const captions = [];
  const demuxer = new TsDemuxer({
    onVideo: () => {},
    onAudio: () => {},
    onCaption: (packet) => captions.push(packet),
  });

  const pmt = makePmtWithCaptionsPacket(0x1fc8, 0x101, 0x102, [
    { pid: 0x230, componentTag: 0x30 },
    { pid: 0x238, componentTag: 0x38 },
  ]);

  const captionPayload = Uint8Array.from([0x80, 0xff, 0xf0, 0x10]);
  const superPayload = Uint8Array.from([0x81, 0xff, 0xf0, 0x20]);
  const capPkts = packetizePes(0x230, makePes(0xbd, 90000, captionPayload, false), 0);
  const superPkts = packetizePes(0x238, makePes(0xbf, 135000, superPayload, false), 0);

  demuxer.push(concat([makePAT(1, 0x1fc8, 0), pmt, ...capPkts.packets, ...superPkts.packets]));

  assert.equal(captions.length, 2);
  assert.equal(captions[0].kind, 'caption');
  assert.equal(captions[0].oneSeg, false);
  assert.equal(captions[1].oneSeg, false);
  assert.equal(captions[0].ptsUs, 1_000_000);
  assert.equal(captions[1].kind, 'super');
  assert.equal(captions[1].ptsUs, 1_500_000);
});

test('only the PAT-selected service supplies video and audio when multiple PMTs repeat', () => {
  const video = [];
  const audio = [];
  const selected = [];
  const demuxer = new TsDemuxer({
    onVideo: (unit) => video.push(unit.timestampUs),
    onAudio: (unit) => audio.push(unit.timestampUs),
    onAudioTracks: (_, pid) => selected.push(pid),
  });
  const picture = concat([
    Uint8Array.of(0, 0, 1),
    makeOneSegSpsNal(),
    Uint8Array.of(0, 0, 1, 0x65, 0x88),
  ]);
  const sound = makeAdtsFrame(Uint8Array.of(0x21, 0x10), 6, 2);
  demuxer.push(
    concat([
      makePAT(1, 0x1fc8),
      makePmtPacket(0x1fc8, 0x101, 0x102),
      makePmtPacket(0x1fc9, 0x201, 0x202, 0, 2),
      ...packetizePes(0x201, makePes(0xe0, 180000, picture), 0).packets,
      ...packetizePes(0x202, makePes(0xc0, 180000, sound), 0).packets,
      ...packetizePes(0x101, makePes(0xe0, 90000, picture), 0).packets,
      ...packetizePes(0x102, makePes(0xc0, 90000, sound), 0).packets,
    ]),
  );
  assert.deepEqual(selected, [0x102]);
  assert.deepEqual(video, [1_000_000]);
  assert.deepEqual(audio, [1_000_000]);
});

test('TsDemuxer locks onto one-seg PMT without PAT and ignores competing service PMTs', () => {
  const video = [];
  const audio = [];
  const services = [];
  const demuxer = new TsDemuxer({
    onVideo: (unit) => video.push(unit.timestampUs),
    onAudio: (unit) => audio.push(unit.timestampUs),
    onServiceSelected: (service) => services.push(service),
  });
  const picture = concat([
    Uint8Array.of(0, 0, 1),
    makeOneSegSpsNal(),
    Uint8Array.of(0, 0, 1, 0x65, 0x88),
  ]);
  const sound = makeAdtsFrame(Uint8Array.of(0x21, 0x10), 6, 2);
  // No PAT at all: first valid one-seg PMT on 0x1fc8 locks the service; 0x1fc9 is ignored.
  demuxer.push(
    concat([
      makePmtPacket(0x1fc8, 0x101, 0x102, 0, 42),
      makePmtPacket(0x1fc9, 0x201, 0x202, 0, 43),
      ...packetizePes(0x201, makePes(0xe0, 180000, picture), 0).packets,
      ...packetizePes(0x202, makePes(0xc0, 180000, sound), 0).packets,
      ...packetizePes(0x101, makePes(0xe0, 90000, picture), 0).packets,
      ...packetizePes(0x102, makePes(0xc0, 90000, sound), 0).packets,
    ]),
  );
  assert.deepEqual(
    services.map((s) => ({ pmtPid: s.pmtPid, programNumber: s.programNumber })),
    [{ pmtPid: 0x1fc8, programNumber: 42 }],
  );
  assert.deepEqual(video, [1_000_000]);
  assert.deepEqual(audio, [1_000_000]);
});

test('live packet index preserves PMT changes and excludes other services without reparsing PSI', async () => {
  const { TransportPipeline } = await import('../src/transport/pipeline.js');
  const pipeline = new TransportPipeline();
  const timestamps = [];
  const demuxer = new TsDemuxer({
    onVideo: assert.fail,
    onAudio: (u) => timestamps.push(u.timestampUs),
  });
  const sound = makeAdtsFrame(Uint8Array.of(0x21, 0x10), 6, 2);
  const audio = (pid, pts) => packetizePes(pid, makePes(0xc0, pts, sound), 0).packets;
  const { playable, groups, servicePid } = pipeline.push(
    concat([
      makePmtPacket(0x1fc8, 0x101, 0x102),
      ...audio(0x102, 90000),
      makePmtPacket(0x1fc9, 0x201, 0x202, 0, 2),
      ...audio(0x202, 180000),
      makePmtPacket(0x1fc8, 0x101, 0x103, 1),
      ...audio(0x103, 270000),
    ]),
  );
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups.map((g) => g.offsets),
    [[188], [5 * 188]],
  );
  for (const i of [0, 2, 4]) playable.fill(0, i * 188, (i + 1) * 188);
  demuxer.setServicePid(servicePid);
  demuxer.pushMedia(playable, groups);
  assert.deepEqual(timestamps, [1_000_000, 3_000_000]);
});
