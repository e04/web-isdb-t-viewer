// @ts-check
/**
 * @typedef {{map: NonNullable<ReturnType<typeof import('../transport/psi.js').parsePmtSection>>, offsets:number[]}} MediaGroup
 * @typedef {{ servicePid?: number | null, discontinuity?: boolean, groups?: MediaGroup[] }} TransportMeta
 * @typedef {(bytes: Uint8Array, meta?: TransportMeta) => void} TransportListener
 */

// A session-scoped source: samples never pass through React state updates.
export class LiveTransport {
  constructor() {
    /** @type {{ bytes: Uint8Array, meta?: TransportMeta }[]} */
    this.queue = [];
    this.size = 0;
    this.closed = false;
    /** @type {TransportListener | null} */
    this.listener = null;
    /** @type {((port:MessagePort)=>void)|null} */
    this.connectPort = null;
  }
  /**
   * @param {Uint8Array} bytes
   * @param {TransportMeta} [meta]
   */
  write(bytes, meta) {
    if (this.closed || !bytes.length) return true;
    if (this.listener) this.listener(bytes, meta);
    else {
      if (this.size + bytes.length > 2 * 1024 * 1024) return false;
      this.queue.push({ bytes, meta });
      this.size += bytes.length;
    }
    return true;
  }
  /** @param {TransportListener} listener @param {(port:MessagePort)=>void} [connectPort] */
  subscribe(listener, connectPort) {
    if (this.closed) return () => {};
    this.listener = listener;
    this.connectPort = connectPort ?? null;
    for (const entry of this.queue) listener(entry.bytes, entry.meta);
    this.queue = [];
    this.size = 0;
    return () => {
      if (this.listener === listener) {
        this.listener = null;
        this.connectPort = null;
      }
    };
  }
  close() {
    this.closed = true;
    this.connectPort = null;
    this.listener = null;
    this.queue = [];
    this.size = 0;
  }
}
