// @ts-check
// A session-scoped source: samples never pass through React state updates.
export class LiveTransport {
  constructor() {
    /** @type {Uint8Array[]} */
    this.queue = [];
    this.size = 0;
    this.closed = false;
    /** @type {((bytes:Uint8Array)=>void) | null} */
    this.listener = null;
  }
  /** @param {Uint8Array} bytes */
  write(bytes) {
    if (this.closed || !bytes.length) return true;
    if (this.listener) this.listener(bytes);
    else {
      if (this.size + bytes.length > 2 * 1024 * 1024) return false;
      this.queue.push(bytes);
      this.size += bytes.length;
    }
    return true;
  }
  /** @param {(bytes:Uint8Array)=>void} listener */
  subscribe(listener) {
    if (this.closed) return () => {};
    this.listener = listener;
    for (const bytes of this.queue) listener(bytes);
    this.queue = [];
    this.size = 0;
    return () => {
      if (this.listener === listener) this.listener = null;
    };
  }
  close() {
    this.closed = true;
    this.listener = null;
    this.queue = [];
    this.size = 0;
  }
}
