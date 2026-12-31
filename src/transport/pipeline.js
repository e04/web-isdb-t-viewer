import { TransportJoiner } from './joiner.js';
import { ProgramInformation } from './program-information.js';
import {
  isOneSegPmtPid,
  parsePmtSection,
  PsiSectionAssembler,
  SI_PIDS,
  TS_PACKET_SIZE,
} from './psi.js';

export class TransportPipeline {
  joiner = new TransportJoiner();
  psi = new PsiSectionAssembler(4096);
  information = new ProgramInformation();
  /** @type {{ pid: number, number: number } | null} */
  program = null;
  /** @type {NonNullable<ReturnType<typeof parsePmtSection>> | null} */
  map = null;
  mediaPids = new Set();

  // Only the decoder worker owns the joiner and PSI/SI state. When no media
  // port is attached, send the same indexed batch through the session queue.
  /** @param {Uint8Array} bytes @param {MessagePort | null} [port] */
  deliver(bytes, port) {
    const { playable, programInformation, servicePid, discontinuity, groups } = this.push(bytes);
    const meta = { servicePid, discontinuity };
    if (port && playable.length) {
      port.postMessage(
        {
          type: 'transport',
          buffer: playable.buffer,
          byteOffset: playable.byteOffset,
          byteLength: playable.byteLength,
          ...meta,
          groups,
        },
        [playable.buffer],
      );
    }
    return {
      bytes: port ? new Uint8Array() : playable,
      delivery: { ...meta, programInformation, direct: !!port, ...(port ? {} : { groups }) },
    };
  }

  push(bytes) {
    const joined = this.joiner.push(bytes);
    if (joined.discontinuity) {
      this.psi.reset();
    }

    // Preserve PMT changes in packet order. Each batch is self-contained so
    // a new player can join without waiting for the next PMT repetition.
    const joinedBytes = joined.bytes;
    const groups = [];
    let group = null;
    for (let at = 0; at + TS_PACKET_SIZE <= joinedBytes.length; at += TS_PACKET_SIZE) {
      const packet = joinedBytes.subarray(at, at + TS_PACKET_SIZE);
      const pid = ((packet[1] & 0x1f) << 8) | packet[2];
      if (this.map && this.mediaPids.has(pid)) {
        if (!group) {
          group = { map: this.map, offsets: [] };
          groups.push(group);
        }
        group.offsets.push(at);
        continue;
      }
      if (!isOneSegPmtPid(pid) && !SI_PIDS.has(pid)) continue;
      this.psi.pushPacket(packet, (sectionPid, section) => {
        if (isOneSegPmtPid(sectionPid)) {
          const pmt = parsePmtSection(section);
          if (pmt && pmt.videoPid !== null && (!this.program || this.program.pid === sectionPid)) {
            this.program = { pid: sectionPid, number: pmt.programNumber };
            this.map = pmt;
            this.mediaPids = new Set([
              pmt.videoPid,
              ...pmt.audioTracks.map((t) => t.pid),
              ...pmt.privateStreams.map((t) => t.pid),
            ]);
            group = null;
          }
        } else {
          this.information.consumeSection(section, sectionPid);
        }
      });
    }

    if (this.map && !group) groups.push({ map: this.map, offsets: [] });
    const programInformation = this.information.getInfo(this.program?.number ?? null);
    return {
      groups,
      playable: this.program ? joinedBytes : new Uint8Array(),
      servicePid: this.program?.pid ?? null,
      programInformation,
      discontinuity: joined.discontinuity,
      overlap: joined.overlap,
    };
  }
}
