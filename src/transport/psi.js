// @ts-check
// Shared MPEG-2 TS PSI/SI section assembly, CRC-32 validation, and PAT/PMT parsing.

export const TS_PACKET_SIZE = 188;
export const ONESEG_PMT_PID_MIN = 0x1fc8;
export const ONESEG_PMT_PID_MAX = 0x1fcf;
export const SI_PIDS = new Set([0x10, 0x11, 0x12, 0x26, 0x27]);

/** @param {Uint8Array} bytes */
export function crc32Mpeg(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
    }
  }
  return crc >>> 0;
}

/** @param {number} pid */
export function isOneSegPmtPid(pid) {
  return pid >= ONESEG_PMT_PID_MIN && pid <= ONESEG_PMT_PID_MAX;
}

/**
 * Reassembles PSI/SI sections per PID with pointer_field handling,
 * continuity counter validation, and multi-section packet support.
 */
export class PsiSectionAssembler {
  constructor(maxSectionLength = 4096) {
    this.maxSectionLength = maxSectionLength;
    /** @type {Map<number, { cc: number, bytes: number[] }>} */
    this.sections = new Map();
  }

  reset() {
    this.sections.clear();
  }

  /** @param {number} pid */
  clearPid(pid) {
    this.sections.delete(pid);
  }

  /**
   * Feed a 188-byte TS packet for a PSI/SI PID.
   * Calls `onSection(pid, section)` for each complete section extracted.
   * @param {Uint8Array} packet
   * @param {(pid: number, section: Uint8Array) => void} onSection
   */
  pushPacket(packet, onSection) {
    const pid = ((packet[1] & 0x1f) << 8) | packet[2];
    if (packet[0] !== 0x47 || packet[1] & 0x80 || packet[3] & 0xc0) {
      this.sections.delete(pid);
      return;
    }
    const adaptation = !!(packet[3] & 0x20);
    if (adaptation && packet[4] > 0 && packet[5] & 0x80) {
      this.sections.delete(pid);
    }
    if (!(packet[3] & 0x10)) return;

    let offset = 4 + (adaptation ? 1 + packet[4] : 0);
    if (offset >= TS_PACKET_SIZE) {
      this.sections.delete(pid);
      return;
    }

    const cc = packet[3] & 0x0f;
    let state = this.sections.get(pid);
    if (state?.cc === cc) return;
    if (state && ((state.cc + 1) & 0x0f) !== cc) {
      this.sections.delete(pid);
      state = undefined;
    }

    if (packet[1] & 0x40) {
      const pointer = packet[offset++];
      if (offset + pointer > TS_PACKET_SIZE) {
        this.sections.delete(pid);
        return;
      }
      if (state?.bytes.length && pointer > 0) {
        this.append(pid, state, packet.subarray(offset, offset + pointer), false, onSection);
      }
      offset += pointer;
      state = { cc, bytes: [] };
      this.sections.set(pid, state);
    } else if (!state?.bytes.length) {
      return;
    }

    state.cc = cc;
    this.append(pid, state, packet.subarray(offset, TS_PACKET_SIZE), true, onSection);
  }

  /**
   * @param {number} pid
   * @param {{ cc: number, bytes: number[] }} state
   * @param {Uint8Array} bytes
   * @param {boolean} multiple
   * @param {(pid: number, section: Uint8Array) => void} onSection
   */
  append(pid, state, bytes, multiple, onSection) {
    for (let i = 0; i < bytes.length; i++) state.bytes.push(bytes[i]);
    while (state.bytes.length >= 3) {
      if (state.bytes[0] === 0xff) {
        state.bytes = [];
        return;
      }
      const length = 3 + ((state.bytes[1] & 0x0f) << 8) + state.bytes[2];
      if (length < 12 || length > this.maxSectionLength) {
        this.sections.delete(pid);
        return;
      }
      if (state.bytes.length < length) return;
      const section = Uint8Array.from(state.bytes.splice(0, length));
      onSection(pid, section);
      if (!multiple) {
        state.bytes = [];
        return;
      }
    }
  }
}

/**
 * Parse ES descriptors for stream_identifier (0x52) and ISO 639 language (0x0a).
 * @param {Uint8Array} data
 * @returns {{ componentTag?: number, language?: string }}
 */
export function parseEsDescriptors(data) {
  /** @type {number | undefined} */
  let componentTag;
  /** @type {string | undefined} */
  let language;
  let pos = 0;
  while (pos + 2 <= data.length) {
    const tag = data[pos];
    const len = data[pos + 1];
    const bodyStart = pos + 2;
    const bodyEnd = bodyStart + len;
    if (bodyEnd > data.length) break;
    if (tag === 0x52 && len >= 1) {
      componentTag = data[bodyStart];
    } else if (tag === 0x0a && len >= 3 && language === undefined) {
      const code = String.fromCharCode(data[bodyStart], data[bodyStart + 1], data[bodyStart + 2]);
      if (/^[a-zA-Z]{3}$/.test(code)) {
        language = code.toLowerCase();
      }
    }
    pos = bodyEnd;
  }
  return { componentTag, language };
}

/**
 * Parse a PAT section (table_id 0x00) with CRC-32 validation.
 * @param {Uint8Array} section
 * @returns {{ programNumber: number, pmtPid: number }[] | null}
 */
export function parsePatSection(section) {
  if (section.length < 16 || section[0] !== 0x00 || !(section[5] & 1)) return null;
  if (crc32Mpeg(section) !== 0) return null;
  const entries = [];
  for (let i = 8; i + 4 <= section.length - 4; i += 4) {
    const programNumber = (section[i] << 8) | section[i + 1];
    const pmtPid = ((section[i + 2] & 0x1f) << 8) | section[i + 3];
    if (programNumber !== 0) {
      entries.push({ programNumber, pmtPid });
    }
  }
  return entries;
}

/**
 * Parse a PMT section (table_id 0x02) with CRC-32 validation.
 * @param {Uint8Array} section
 * @returns {{
 *   programNumber: number,
 *   videoPid: number | null,
 *   audioTracks: { pid: number, componentTag?: number, language?: string }[],
 *   privateStreams: { pid: number, componentTag?: number }[]
 * } | null}
 */
export function parsePmtSection(section) {
  if (section.length < 16 || section[0] !== 0x02 || !(section[5] & 1)) return null;
  if (crc32Mpeg(section) !== 0) return null;
  const programNumber = (section[3] << 8) | section[4];
  const programInfoLength = ((section[10] & 0x0f) << 8) | section[11];
  let pos = 12 + programInfoLength;
  if (pos > section.length - 4) return null;

  /** @type {number | null} */
  let videoPid = null;
  /** @type {{ pid: number, componentTag?: number, language?: string }[]} */
  const audioTracks = [];
  /** @type {{ pid: number, componentTag?: number }[]} */
  const privateStreams = [];

  while (pos + 5 <= section.length - 4) {
    const streamType = section[pos];
    const elementaryPid = ((section[pos + 1] & 0x1f) << 8) | section[pos + 2];
    const esInfoLength = ((section[pos + 3] & 0x0f) << 8) | section[pos + 4];
    const esInfoEnd = Math.min(pos + 5 + esInfoLength, section.length - 4);
    if (streamType === 0x1b && videoPid === null) {
      videoPid = elementaryPid;
    } else if (streamType === 0x0f) {
      const descriptors = parseEsDescriptors(section.subarray(pos + 5, esInfoEnd));
      audioTracks.push({ pid: elementaryPid, ...descriptors });
    } else if (streamType === 0x06) {
      const descriptors = parseEsDescriptors(section.subarray(pos + 5, esInfoEnd));
      privateStreams.push({ pid: elementaryPid, componentTag: descriptors.componentTag });
    }
    pos += 5 + esInfoLength;
  }

  return { programNumber, videoPid, audioTracks, privateStreams };
}
