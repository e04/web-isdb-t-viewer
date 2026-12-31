import { aacPceConfig } from './aac-pce.js';
import { splitH264AccessUnits } from './h264-access-units.js';
import {
  isOneSegPmtPid,
  parsePatSection,
  parsePmtSection,
  PsiSectionAssembler,
  SI_PIDS,
  TS_PACKET_SIZE,
} from '../transport/psi.js';

const PTS_WRAP = 8589934592; // 2^33
const PTS_HALF = 4294967296; // 2^32
const DEFAULT_FRAME_DURATION_90K = 6006; // 30000 / 2002 ≈ 14.985 fps (one-seg default)
const ADTS_FREQUENCIES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

export interface VideoAccessUnit {
  data: Uint8Array;
  keyframe: boolean;
  timestampUs: number;
  durationUs: number;
  codec: string;
  codedWidth?: number;
  codedHeight?: number;
}

export interface AudioTrackInfo {
  pid: number;
  componentTag?: number;
  language?: string;
}

export interface AudioAccessUnit {
  data: Uint8Array;
  timestampUs: number;
  durationUs: number;
  codec: string;
  sampleRate: number;
  numberOfChannels: number;
  dualMono: boolean;
  description: Uint8Array;
}

export type CaptionKind = 'caption' | 'super';

export interface CaptionPacket {
  kind: CaptionKind;
  oneSeg: boolean;
  data: Uint8Array;
  ptsUs: number;
  dtsUs: number;
}

export interface DemuxerCallbacks {
  onVideo: (unit: VideoAccessUnit) => void;
  onAudio: (unit: AudioAccessUnit) => void;
  onCaption?: (packet: CaptionPacket) => void;
  onAudioTracks?: (tracks: AudioTrackInfo[], activePid: number | null) => void;
  onServiceSelected?: (service: { pmtPid: number; programNumber: number }) => void;
  onSiSection?: (pid: number, section: Uint8Array) => void;
  onVideoDiscontinuity?: () => void;
  onAudioDiscontinuity?: () => void;
}

export interface ParsedSps {
  codec: string;
  codedWidth?: number;
  codedHeight?: number;
  frameDuration90k?: number;
}

interface PesState {
  cc: number | null;
  lastPusi: boolean;
  lastPayload: Uint8Array | null;
  synced: boolean;
  chunks: Uint8Array[];
  totalBytes: number;
  expectedLength: number | null;
}

interface CachedAudioConfig {
  codec: string;
  sampleRate: number;
  numberOfChannels: number;
  dualMono: boolean;
  description: Uint8Array;
}

function hex2(value: number): string {
  return value.toString(16).padStart(2, '0');
}

function removeEmulationPrevention(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(nal.length);
  let len = 0;
  let zeros = 0;
  for (let i = 0; i < nal.length; i++) {
    const b = nal[i];
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out[len++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, len);
}

class BitReader {
  private readonly data: Uint8Array;
  private bitPos = 0;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  readBits(count: number): number {
    if (this.bitPos + count > this.data.length * 8) {
      throw new Error('Unexpected end of bitstream');
    }
    let value = 0;
    for (let i = 0; i < count; i++) {
      value = value * 2 + ((this.data[this.bitPos >>> 3] >>> (7 - (this.bitPos & 7))) & 1);
      this.bitPos++;
    }
    return value;
  }

  readUE(): number {
    let leadingZeros = 0;
    while (this.readBits(1) === 0) {
      leadingZeros++;
      if (leadingZeros > 31) throw new Error('Invalid Exp-Golomb code');
    }
    if (leadingZeros === 0) return 0;
    return (1 << leadingZeros) - 1 + this.readBits(leadingZeros);
  }

  readSE(): number {
    const code = this.readUE();
    return code & 1 ? (code + 1) >>> 1 : -(code >>> 1);
  }

  skipScalingList(size: number): void {
    let lastScale = 8;
    let nextScale = 8;
    for (let j = 0; j < size; j++) {
      if (nextScale !== 0) {
        const deltaScale = this.readSE();
        nextScale = (lastScale + deltaScale + 256) % 256;
      }
      lastScale = nextScale === 0 ? lastScale : nextScale;
    }
  }
}

export function parseSps(nalWithoutStartCode: Uint8Array): ParsedSps | null {
  if (nalWithoutStartCode.length < 4 || (nalWithoutStartCode[0] & 31) !== 7) return null;
  const rbsp = removeEmulationPrevention(nalWithoutStartCode.subarray(1));
  if (rbsp.length < 3) return null;
  const profileIdc = rbsp[0];
  const constraintFlags = rbsp[1];
  const levelIdc = rbsp[2];
  const result: ParsedSps = {
    codec: `avc1.${hex2(profileIdc)}${hex2(constraintFlags)}${hex2(levelIdc)}`,
  };

  try {
    const br = new BitReader(rbsp.subarray(3));
    br.readUE(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    let separateColourPlaneFlag = 0;
    if (
      profileIdc === 100 ||
      profileIdc === 110 ||
      profileIdc === 122 ||
      profileIdc === 244 ||
      profileIdc === 44 ||
      profileIdc === 83 ||
      profileIdc === 86 ||
      profileIdc === 118 ||
      profileIdc === 128 ||
      profileIdc === 138 ||
      profileIdc === 139 ||
      profileIdc === 134 ||
      profileIdc === 135
    ) {
      chromaFormatIdc = br.readUE();
      if (chromaFormatIdc === 3) separateColourPlaneFlag = br.readBits(1);
      br.readUE(); // bit_depth_luma_minus8
      br.readUE(); // bit_depth_chroma_minus8
      br.readBits(1); // qpprime_y_zero_transform_bypass_flag
      if (br.readBits(1)) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          if (br.readBits(1)) br.skipScalingList(i < 6 ? 16 : 64);
        }
      }
    }

    br.readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = br.readUE();
    if (picOrderCntType === 0) {
      br.readUE(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      br.readBits(1);
      br.readSE();
      br.readSE();
      const numRefFramesInCycle = br.readUE();
      for (let i = 0; i < numRefFramesInCycle; i++) br.readSE();
    }

    br.readUE(); // max_num_ref_frames
    br.readBits(1); // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbsMinus1 = br.readUE();
    const picHeightInMapUnitsMinus1 = br.readUE();
    const frameMbsOnlyFlag = br.readBits(1);
    if (!frameMbsOnlyFlag) br.readBits(1); // mb_adaptive_frame_field_flag
    br.readBits(1); // direct_8x8_inference_flag

    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    if (br.readBits(1)) {
      cropLeft = br.readUE();
      cropRight = br.readUE();
      cropTop = br.readUE();
      cropBottom = br.readUE();
    }

    const chromaArrayType = separateColourPlaneFlag === 0 ? chromaFormatIdc : 0;
    const cropUnitX = chromaArrayType === 0 ? 1 : chromaFormatIdc === 3 ? 1 : 2;
    const cropUnitY =
      (chromaArrayType === 0 ? 1 : chromaFormatIdc === 1 ? 2 : 1) * (2 - frameMbsOnlyFlag);
    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
    const height =
      (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
      (cropTop + cropBottom) * cropUnitY;
    if (width > 0 && height > 0) {
      result.codedWidth = width;
      result.codedHeight = height;
    }

    if (br.readBits(1)) {
      // vui_parameters_present_flag
      if (br.readBits(1)) {
        const aspectRatioIdc = br.readBits(8);
        if (aspectRatioIdc === 255) br.readBits(32);
      }
      if (br.readBits(1)) br.readBits(1); // overscan_info
      if (br.readBits(1)) {
        br.readBits(4); // video_format + full_range
        if (br.readBits(1)) br.readBits(24); // colour_description
      }
      if (br.readBits(1)) {
        br.readUE();
        br.readUE();
      }
      if (br.readBits(1)) {
        const numUnitsInTick = br.readBits(32);
        const timeScale = br.readBits(32);
        br.readBits(1); // fixed_frame_rate_flag
        if (numUnitsInTick > 0 && timeScale > 0) {
          result.frameDuration90k = (90000 * 2 * numUnitsInTick) / timeScale;
        }
      }
    }
  } catch {
    // Keep codec string even if optional SPS/VUI fields are truncated.
  }

  return result;
}

interface NalUnit {
  type: number;
  start: number;
  payloadStart: number;
  end: number;
}

function findNalUnits(data: Uint8Array): NalUnit[] {
  const starts: { start: number; payloadStart: number }[] = [];
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue;
    if (data[i + 2] === 1) {
      starts.push({ start: i, payloadStart: i + 3 });
      i += 2;
    } else if (data[i + 2] === 0 && data[i + 3] === 1) {
      starts.push({ start: i, payloadStart: i + 4 });
      i += 3;
    }
  }
  const units: NalUnit[] = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i].start;
    const payloadStart = starts[i].payloadStart;
    const end = i + 1 < starts.length ? starts[i + 1].start : data.length;
    if (payloadStart < end) {
      units.push({
        type: data[payloadStart] & 31,
        start,
        payloadStart,
        end,
      });
    }
  }
  return units;
}

function concatBytes(chunks: Uint8Array[], totalLength?: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  let length = totalLength ?? 0;
  if (totalLength === undefined) {
    for (const c of chunks) length += c.length;
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function createPesState(): PesState {
  return {
    cc: null,
    lastPusi: false,
    lastPayload: null,
    synced: false,
    chunks: [],
    totalBytes: 0,
    expectedLength: null,
  };
}

function parsePts90k(pes: Uint8Array, offset: number): number {
  const b0 = (pes[offset] >>> 1) & 0x07;
  const b1 = pes[offset + 1];
  const b2 = (pes[offset + 2] >>> 1) & 0x7f;
  const b3 = pes[offset + 3];
  const b4 = (pes[offset + 4] >>> 1) & 0x7f;
  return b0 * 1073741824 + (b1 << 22) + (b2 << 15) + (b3 << 7) + b4;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function audioTracksEqual(a: AudioTrackInfo[], b: AudioTrackInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].pid !== b[i].pid ||
      a[i].componentTag !== b[i].componentTag ||
      a[i].language !== b[i].language
    ) {
      return false;
    }
  }
  return true;
}

interface PrivateStreamInfo {
  pid: number;
  componentTag?: number;
}

function selectCaptionPids(streams: PrivateStreamInfo[]): {
  captionPid: number | null;
  superimposePid: number | null;
} {
  if (streams.length === 0) return { captionPid: null, superimposePid: null };
  // ARIB TR-B14 stream_identifier (0x52) component_tag:
  // One-seg: 0x87 caption, 0x88 superimpose.
  // Full-seg: 0x30..0x37 caption, 0x38..0x3f superimpose.
  const isSuperTag = (tag?: number) =>
    tag === 0x88 || (tag !== undefined && tag >= 0x38 && tag <= 0x3f);

  const caption =
    streams.find((s) => s.componentTag === 0x87) ??
    streams.find((s) => s.componentTag === 0x30) ??
    streams.find(
      (s) => s.componentTag !== undefined && s.componentTag >= 0x30 && s.componentTag <= 0x37,
    ) ??
    streams.find((s) => !isSuperTag(s.componentTag));
  const captionPid = caption?.pid ?? null;

  const superimpose =
    streams.find((s) => s.componentTag === 0x88 && s.pid !== captionPid) ??
    streams.find((s) => s.componentTag === 0x38 && s.pid !== captionPid) ??
    streams.find((s) => isSuperTag(s.componentTag) && s.pid !== captionPid);
  const superimposePid = superimpose?.pid ?? null;

  return { captionPid, superimposePid };
}

export class TsDemuxer {
  private readonly callbacks: DemuxerCallbacks;
  private remainder = new Uint8Array(0);
  private psi = new PsiSectionAssembler(4096);
  private pmtPid: number | null = null;
  private programNumber: number | null = null;
  private serviceLocked = false;
  private videoPid: number | null = null;
  private audioPid: number | null = null;
  private oneSegCaption = true;
  private oneSegSuper = true;
  private captionPid: number | null = null;
  private superimposePid: number | null = null;
  private audioTracks: AudioTrackInfo[] = [];
  private videoPes = createPesState();
  private audioPes = createPesState();
  private captionPes = createPesState();
  private superimposePes = createPesState();

  private ptsBaseRaw: number | null = null;
  private ptsUnwrappedBase = 0;

  private spsInfo: ParsedSps | null = null;
  private spsAnnexB: Uint8Array | null = null;
  private ppsAnnexB: Uint8Array | null = null;

  private audioRemainder = new Uint8Array(0);
  private audioConfig: CachedAudioConfig | null = null;
  private lastAudioPts90k: number | null = null;

  constructor(callbacks: DemuxerCallbacks) {
    this.callbacks = callbacks;
  }

  reset(): void {
    this.remainder = new Uint8Array(0);
    this.psi.reset();
    this.videoPes = createPesState();
    this.audioPes = createPesState();
    this.captionPes = createPesState();
    this.superimposePes = createPesState();
    this.audioRemainder = new Uint8Array(0);
    this.lastAudioPts90k = null;
  }

  notifyDiscontinuity(): void {
    this.psi.reset();
    this.videoPes = createPesState();
    this.audioPes = createPesState();
    this.captionPes = createPesState();
    this.superimposePes = createPesState();
    this.audioRemainder = new Uint8Array(0);
    this.lastAudioPts90k = null;
    this.callbacks.onVideoDiscontinuity?.();
    this.callbacks.onAudioDiscontinuity?.();
  }

  setServicePid(pid: number): void {
    if (this.pmtPid === pid && this.serviceLocked) return;
    this.pmtPid = pid;
    this.serviceLocked = true;
    this.psi.reset();
  }

  selectAudioPid(pid: number): boolean {
    if (!this.audioTracks.some((track) => track.pid === pid)) return false;
    if (this.audioPid === pid) return true;
    this.audioPid = pid;
    this.audioPes = createPesState();
    this.audioRemainder = new Uint8Array(0);
    this.audioConfig = null;
    this.lastAudioPts90k = null;
    this.callbacks.onAudioTracks?.([...this.audioTracks], this.audioPid);
    return true;
  }

  push(bytes: Uint8Array): void {
    if (!bytes.length) return;
    const buffer =
      this.remainder.length > 0
        ? concatBytes([this.remainder, bytes], this.remainder.length + bytes.length)
        : bytes;

    let offset = 0;
    while (offset + TS_PACKET_SIZE <= buffer.length) {
      if (buffer[offset] !== 0x47) {
        const nextSync = buffer.indexOf(0x47, offset + 1);
        if (nextSync < 0) {
          this.remainder = new Uint8Array(0);
          return;
        }
        offset = nextSync;
        continue;
      }
      this.parsePacket(buffer.subarray(offset, offset + TS_PACKET_SIZE));
      offset += TS_PACKET_SIZE;
    }

    this.remainder = offset < buffer.length ? buffer.slice(offset) : new Uint8Array(0);
  }

  // Live reception already validated the PSI. Visit only indexed PES packets.
  pushMedia(bytes: Uint8Array, groups: import('./live-transport.js').MediaGroup[]): void {
    for (const { map, offsets } of groups) {
      this.applyProgramMap(map);
      for (const at of offsets) this.parsePacket(bytes.subarray(at, at + TS_PACKET_SIZE));
    }
  }

  private unwrapPts90k(raw90k: number): number {
    if (this.ptsBaseRaw === null) {
      this.ptsBaseRaw = raw90k;
      this.ptsUnwrappedBase = raw90k;
      return raw90k;
    }
    let diff = raw90k - this.ptsBaseRaw;
    if (diff < -PTS_HALF) diff += PTS_WRAP;
    else if (diff > PTS_HALF) diff -= PTS_WRAP;
    this.ptsBaseRaw = raw90k;
    this.ptsUnwrappedBase += diff;
    return this.ptsUnwrappedBase;
  }

  private unwrapCaptionPts90k(raw90k: number): number {
    if (this.ptsBaseRaw === null) return raw90k;
    let diff = raw90k - this.ptsBaseRaw;
    if (diff < -PTS_HALF) diff += PTS_WRAP;
    else if (diff > PTS_HALF) diff -= PTS_WRAP;
    return this.ptsUnwrappedBase + diff;
  }

  private parsePacket(packet: Uint8Array): void {
    // Transport error indicator
    if (packet[1] & 0x80) return;

    const pusi = !!(packet[1] & 0x40);
    const pid = ((packet[1] & 0x1f) << 8) | packet[2];
    const hasAdaptation = !!(packet[3] & 0x20);
    const hasPayload = !!(packet[3] & 0x10);
    const cc = packet[3] & 0x0f;

    if (!hasPayload) return;

    let offset = 4;
    if (hasAdaptation) {
      const adaptationLength = packet[4];
      offset += 1 + adaptationLength;
    }
    if (offset >= TS_PACKET_SIZE) return;

    const payload = packet.subarray(offset, TS_PACKET_SIZE);

    if (
      (pid === 0 && !this.serviceLocked) ||
      pid === this.pmtPid ||
      (this.pmtPid === null && isOneSegPmtPid(pid)) ||
      (this.callbacks.onSiSection && SI_PIDS.has(pid))
    ) {
      this.psi.pushPacket(packet, (sectionPid, section) => {
        this.handlePsiSection(sectionPid, section);
      });
      return;
    }

    if (pid === this.videoPid) {
      this.handlePesPacket(this.videoPes, pusi, cc, payload, 'video');
    } else if (pid === this.audioPid) {
      this.handlePesPacket(this.audioPes, pusi, cc, payload, 'audio');
    } else if (pid === this.captionPid) {
      this.handlePesPacket(this.captionPes, pusi, cc, payload, 'caption');
    } else if (pid === this.superimposePid) {
      this.handlePesPacket(this.superimposePes, pusi, cc, payload, 'super');
    }
  }

  private handlePsiSection(pid: number, section: Uint8Array): void {
    if (SI_PIDS.has(pid)) {
      this.callbacks.onSiSection?.(pid, section);
      return;
    }
    if (pid === 0 && section[0] === 0x00) {
      if (this.serviceLocked) return;
      const entries = parsePatSection(section);
      if (entries && entries.length > 0) {
        this.pmtPid = entries[0].pmtPid;
      }
      return;
    }
    if (section[0] === 0x02) {
      this.handlePmtSection(pid, section);
    }
  }

  private handlePmtSection(pid: number, section: Uint8Array): void {
    if (this.pmtPid !== null && pid !== this.pmtPid) return;
    const parsed = parsePmtSection(section);
    if (!parsed) return;
    // Lock onto the first valid one-seg PMT carrying H.264 video (no synthetic PAT needed).
    if (this.pmtPid === null) {
      if (parsed.videoPid === null) return;
      this.pmtPid = pid;
      this.serviceLocked = true;
    }
    this.applyProgramMap(parsed);
  }

  private applyProgramMap(parsed: NonNullable<ReturnType<typeof parsePmtSection>>): void {
    if (this.programNumber !== parsed.programNumber && this.pmtPid !== null) {
      this.programNumber = parsed.programNumber;
      this.callbacks.onServiceSelected?.({
        pmtPid: this.pmtPid,
        programNumber: parsed.programNumber,
      });
    }

    const {
      videoPid: foundVideo,
      audioTracks: foundAudioTracks,
      privateStreams: foundPrivateStreams,
    } = parsed;
    if (foundVideo !== null && foundVideo !== this.videoPid) {
      this.videoPid = foundVideo;
      this.videoPes = createPesState();
    }
    const { captionPid: nextCaptionPid, superimposePid: nextSuperPid } =
      selectCaptionPids(foundPrivateStreams);
    // Fall back to one-seg for private streams without a component tag.
    const captionTag = foundPrivateStreams.find((s) => s.pid === nextCaptionPid)?.componentTag;
    this.oneSegCaption = captionTag === undefined || captionTag === 0x87;
    this.oneSegSuper = foundPrivateStreams.some(
      (s) => s.pid === nextSuperPid && s.componentTag === 0x88,
    );
    if (nextCaptionPid !== this.captionPid) {
      this.captionPid = nextCaptionPid;
      this.captionPes = createPesState();
    }
    if (nextSuperPid !== this.superimposePid) {
      this.superimposePid = nextSuperPid;
      this.superimposePes = createPesState();
    }
    const prevAudioPid = this.audioPid;
    let nextAudioPid = this.audioPid;
    if (foundAudioTracks.length > 0) {
      if (nextAudioPid === null || !foundAudioTracks.some((t) => t.pid === nextAudioPid)) {
        nextAudioPid = foundAudioTracks[0].pid;
      }
    } else {
      nextAudioPid = null;
    }
    const tracksChanged = !audioTracksEqual(this.audioTracks, foundAudioTracks);
    const pidChanged = nextAudioPid !== prevAudioPid;
    if (tracksChanged) {
      this.audioTracks = foundAudioTracks;
    }
    if (pidChanged) {
      this.audioPid = nextAudioPid;
      this.audioPes = createPesState();
      this.audioRemainder = new Uint8Array(0);
      this.audioConfig = null;
      this.lastAudioPts90k = null;
    }
    if (tracksChanged || pidChanged) {
      this.callbacks.onAudioTracks?.([...this.audioTracks], this.audioPid);
    }
  }

  private handlePesPacket(
    state: PesState,
    pusi: boolean,
    cc: number,
    payload: Uint8Array,
    kind: 'video' | 'audio' | 'caption' | 'super',
  ): void {
    // Ignore duplicate TS packets
    if (
      state.cc !== null &&
      cc === state.cc &&
      state.lastPusi === pusi &&
      state.lastPayload !== null &&
      bytesEqual(payload, state.lastPayload)
    ) {
      return;
    }

    const expectedCc = state.cc !== null ? (state.cc + 1) & 15 : null;
    const discontinuous = expectedCc !== null && cc !== expectedCc;
    state.cc = cc;
    state.lastPusi = pusi;
    state.lastPayload = payload.slice();

    if (discontinuous) {
      state.chunks = [];
      state.totalBytes = 0;
      state.expectedLength = null;
      state.synced = false;
      if (kind === 'video') {
        this.callbacks.onVideoDiscontinuity?.();
      } else if (kind === 'audio') {
        this.audioRemainder = new Uint8Array(0);
        this.lastAudioPts90k = null;
        this.callbacks.onAudioDiscontinuity?.();
      }
    }

    if (pusi) {
      if (state.synced && state.chunks.length > 0) {
        if (
          state.expectedLength === 0 ||
          (state.expectedLength !== null && state.totalBytes >= state.expectedLength)
        ) {
          this.flushPes(state, kind);
        }
      }
      state.chunks = [];
      state.totalBytes = 0;
      state.expectedLength = null;
      state.synced = true;
    }

    if (!state.synced) return;

    const copy = payload.slice();
    state.chunks.push(copy);
    state.totalBytes += copy.length;

    if (state.expectedLength === null && state.totalBytes >= 6) {
      const head =
        state.chunks[0].length >= 6 ? state.chunks[0] : concatBytes(state.chunks, state.totalBytes);
      if (head[0] === 0 && head[1] === 0 && head[2] === 1) {
        const pesPacketLength = (head[4] << 8) | head[5];
        state.expectedLength = pesPacketLength === 0 ? 0 : pesPacketLength + 6;
      } else {
        state.chunks = [];
        state.totalBytes = 0;
        state.synced = false;
        return;
      }
    }

    if (
      state.expectedLength !== null &&
      state.expectedLength > 0 &&
      state.totalBytes >= state.expectedLength
    ) {
      this.flushPes(state, kind);
      state.synced = false;
    }
  }

  private flushPes(state: PesState, kind: 'video' | 'audio' | 'caption' | 'super'): void {
    const pes = concatBytes(state.chunks, state.totalBytes);
    const limit =
      state.expectedLength && state.expectedLength > 0
        ? Math.min(state.expectedLength, pes.length)
        : pes.length;
    state.chunks = [];
    state.totalBytes = 0;
    state.expectedLength = null;

    if (limit < 9 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1) return;
    const ptsDtsFlags = (pes[7] >>> 6) & 0x03;
    const headerDataLength = pes[8];
    const payloadOffset = 9 + headerDataLength;
    if (payloadOffset >= limit) return;

    const isCaption = kind === 'caption' || kind === 'super';
    let pts90k: number | null = null;
    let dts90k: number | null = null;
    if ((ptsDtsFlags === 2 || ptsDtsFlags === 3) && headerDataLength >= 5 && 14 <= limit) {
      const rawPts = parsePts90k(pes, 9);
      pts90k = isCaption ? this.unwrapCaptionPts90k(rawPts) : this.unwrapPts90k(rawPts);
      if (isCaption && ptsDtsFlags === 3 && headerDataLength >= 10 && 19 <= limit) {
        dts90k = this.unwrapCaptionPts90k(parsePts90k(pes, 14));
      } else {
        dts90k = pts90k;
      }
    }

    const payload = pes.subarray(payloadOffset, limit);
    if (kind === 'video') {
      if (pts90k !== null) this.handleVideoPes(payload, pts90k);
    } else if (kind === 'audio') {
      this.handleAudioPes(payload, pts90k);
    } else {
      const fallbackPts90k = this.ptsBaseRaw !== null ? this.ptsUnwrappedBase : 0;
      const effectivePts = pts90k ?? fallbackPts90k;
      const effectiveDts = dts90k ?? effectivePts;
      this.callbacks.onCaption?.({
        kind,
        oneSeg: kind === 'caption' ? this.oneSegCaption : this.oneSegSuper,
        data: payload.slice(),
        ptsUs: Math.round((effectivePts * 1_000_000) / 90000),
        dtsUs: Math.round((effectiveDts * 1_000_000) / 90000),
      });
    }
  }

  private handleVideoPes(payload: Uint8Array, pts90k: number): void {
    const units = splitH264AccessUnits(payload) as Uint8Array[];
    let delta90k = 0;

    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      const nals = findNalUnits(unit);
      let hasVcl = false;
      let hasIdr = false;
      let hasSps = false;
      let hasPps = false;

      for (const nal of nals) {
        if (nal.type === 7) {
          hasSps = true;
          const parsed = parseSps(unit.subarray(nal.payloadStart, nal.end));
          if (parsed) this.spsInfo = parsed;
          this.spsAnnexB = unit.slice(nal.start, nal.end);
        } else if (nal.type === 8) {
          hasPps = true;
          this.ppsAnnexB = unit.slice(nal.start, nal.end);
        } else if (nal.type === 5) {
          hasIdr = true;
          hasVcl = true;
        } else if (nal.type >= 1 && nal.type <= 4) {
          hasVcl = true;
        }
      }

      const frameDuration90k = this.spsInfo?.frameDuration90k ?? DEFAULT_FRAME_DURATION_90K;

      if (hasVcl && this.spsInfo) {
        let data = unit;
        if (hasIdr && (!hasSps || !hasPps) && this.spsAnnexB && this.ppsAnnexB) {
          const parts: Uint8Array[] = [];
          if (!hasSps) parts.push(this.spsAnnexB);
          if (!hasPps) parts.push(this.ppsAnnexB);
          parts.push(unit);
          data = concatBytes(parts);
        } else {
          data = unit.slice();
        }

        const unitPts90k = pts90k + delta90k;
        this.callbacks.onVideo({
          data,
          keyframe: hasIdr,
          timestampUs: Math.round((unitPts90k * 1_000_000) / 90000),
          durationUs: Math.round((frameDuration90k * 1_000_000) / 90000),
          codec: this.spsInfo.codec,
          codedWidth: this.spsInfo.codedWidth,
          codedHeight: this.spsInfo.codedHeight,
        });
      }

      delta90k += frameDuration90k;
    }
  }

  private handleAudioPes(payload: Uint8Array, pts90k: number | null): void {
    const data =
      this.audioRemainder.length > 0
        ? concatBytes([this.audioRemainder, payload], this.audioRemainder.length + payload.length)
        : payload;

    let currentPts90k = pts90k ?? this.lastAudioPts90k;
    let offset = 0;

    while (offset + 7 <= data.length) {
      // Find ADTS syncword 0xFFF
      if (data[offset] !== 0xff || (data[offset + 1] & 0xf0) !== 0xf0) {
        offset++;
        continue;
      }

      const protectionAbsent = (data[offset + 1] & 0x01) === 1;
      const headerLength = protectionAbsent ? 7 : 9;
      if (offset + headerLength > data.length) break;

      const frameLength =
        ((data[offset + 3] & 0x03) << 11) |
        (data[offset + 4] << 3) |
        ((data[offset + 5] & 0xe0) >>> 5);

      if (frameLength < headerLength) {
        offset++;
        continue;
      }
      if (offset + frameLength > data.length) break;

      const objectType = ((data[offset + 2] >>> 6) & 0x03) + 1;
      const freqIndex = (data[offset + 2] >>> 2) & 0x0f;
      const channelConfig = ((data[offset + 2] & 0x01) << 2) | ((data[offset + 3] >>> 6) & 0x03);
      const rawFrame = data.slice(offset + headerLength, offset + frameLength);
      offset += frameLength;

      let config: CachedAudioConfig | null = null;
      if (channelConfig === 0) {
        if (rawFrame.length > 0 && rawFrame[0] >>> 5 === 5) {
          try {
            const pce = aacPceConfig({ data: rawFrame });
            config = {
              codec: pce.codec_mimetype,
              sampleRate: pce.sampling_rate,
              numberOfChannels: pce.channel_count,
              dualMono: Boolean(pce.dual_mono),
              description: Uint8Array.from(pce.config),
            };
            this.audioConfig = config;
          } catch {
            // Skip malformed PCE frame
            continue;
          }
        } else if (this.audioConfig) {
          config = this.audioConfig;
        } else {
          // Wait for first PCE frame before initializing decoder
          continue;
        }
      } else {
        const sampleRate = ADTS_FREQUENCIES[freqIndex];
        if (!sampleRate || channelConfig > 7) continue;
        const channels = channelConfig === 7 ? 8 : channelConfig;
        config = {
          codec: `mp4a.40.${objectType}`,
          sampleRate,
          numberOfChannels: channels,
          dualMono: false,
          description: Uint8Array.from([
            (objectType << 3) | (freqIndex >>> 1),
            ((freqIndex & 1) << 7) | (channelConfig << 3),
          ]),
        };
        this.audioConfig = config;
      }

      const frameDuration90k = (1024 * 90000) / config.sampleRate;
      if (currentPts90k !== null) {
        this.callbacks.onAudio({
          data: rawFrame,
          timestampUs: Math.round((currentPts90k * 1_000_000) / 90000),
          durationUs: Math.round((1024 * 1_000_000) / config.sampleRate),
          codec: config.codec,
          sampleRate: config.sampleRate,
          numberOfChannels: config.numberOfChannels,
          dualMono: config.dualMono,
          description: config.description,
        });
        currentPts90k += frameDuration90k;
        this.lastAudioPts90k = currentPts90k;
      }
    }

    this.audioRemainder = offset < data.length ? data.slice(offset) : new Uint8Array(0);
  }
}
