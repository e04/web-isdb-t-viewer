import mpegts from 'mpegts.js';
import type { LiveTransport } from './live-transport.js';

export function attachLivePlayer(
  video: HTMLVideoElement,
  source: LiveTransport,
  report: (message: string) => void,
  recover: (message: string) => void,
) {
  if (!mpegts.getFeatureList().mseLivePlayback)
    throw new Error('Live playback requires Media Source Extensions');
  // Live playback starts only after the startup buffer is ready. Native
  // autoplay would otherwise play early, before begin() chooses its position.
  video.autoplay = false;
  let failed = false;
  class ReceiverLoader extends mpegts.BaseLoader {
    private unsubscribe?: () => void;
    private received = 0;
    constructor() {
      super('rtl-sdr');
    }
    open() {
      this._status = 2;
      this.unsubscribe = source.subscribe((bytes) => {
        if (this._status !== 2 || failed) return;
        const data = bytes.slice().buffer;
        const start = this.received;
        this.received += data.byteLength;
        try {
          this.onDataArrival(data, start, this.received);
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error));
        }
      });
    }
    abort() {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this._status = 4;
    }
    destroy() {
      this.abort();
      super.destroy();
    }
  }
  const player = mpegts.createPlayer(
    { type: 'mpegts', isLive: true, url: 'memory://rtl-sdr' },
    {
      customLoader: ReceiverLoader,
      enableWorker: false,
      enableStashBuffer: false,
      lazyLoad: false,
      liveBufferLatencyChasing: false,
      autoCleanupSourceBuffer: true,
      autoCleanupMaxBackwardDuration: 30,
      autoCleanupMinBackwardDuration: 15,
      fixAudioTimestampGap: true,
    },
  );
  player.on(mpegts.Events.MEDIA_INFO, (info: unknown) =>
    console.info('Live media info', JSON.stringify(info)),
  );
  let started = false,
    disposed = false;
  const begin = () => {
    if (started || disposed || failed || !video.buffered.length) return;
    // Find any contiguous 4-second range so an early reception dropout cannot
    // prevent startup once a later clean segment is buffered.
    let start = -1;
    for (let i = 0; i < video.buffered.length; i++) {
      const rangeStart = video.buffered.start(i),
        rangeEnd = video.buffered.end(i);
      if (rangeEnd - rangeStart >= 4) {
        start = rangeStart;
        break;
      }
    }
    if (start < 0) return;
    started = true;
    // The user may already have pressed play; never replay consumed frames.
    if (video.currentTime < start) video.currentTime = start;
    void player.play()?.catch(() => report('Press play to continue'));
  };
  const recoverGap = () => {
    if (!started || disposed || failed || video.paused || !video.buffered.length) return;
    const now = video.currentTime;
    const firstStart = video.buffered.start(0);
    if (now < firstStart - 0.1) {
      video.currentTime = firstStart;
      return;
    }
    for (let i = 0; i + 1 < video.buffered.length; i++) {
      const rangeEnd = video.buffered.end(i),
        nextStart = video.buffered.start(i + 1);
      if (now >= rangeEnd - 0.3 && now < nextStart) {
        video.currentTime = nextStart;
        return;
      }
    }
  };
  const fail = (message: string) => {
    if (failed || disposed) return;
    failed = true;
    const error = video.error;
    const reason = error ? `MediaError ${error.code}: ${error.message || message}` : message;
    // Never destroy the demuxer from inside its own data-arrival callback.
    // Stop feeding it immediately, then replace the stream after it unwinds.
    queueMicrotask(() => {
      if (!disposed) recover(reason);
    });
  };
  const mediaError = () => fail('Video playback failed');
  player.on(mpegts.Events.ERROR, (type: string, detail: string, info?: { msg?: string }) =>
    fail(`${type}/${detail}: ${info?.msg || detail}`),
  );
  video.addEventListener('error', mediaError);
  video.addEventListener('progress', begin);
  video.addEventListener('canplay', begin);
  video.addEventListener('waiting', recoverGap);
  video.addEventListener('stalled', recoverGap);
  video.addEventListener('timeupdate', recoverGap);
  video.addEventListener('progress', recoverGap);
  player.attachMediaElement(video);
  player.load();
  return () => {
    disposed = true;
    video.removeEventListener('error', mediaError);
    video.removeEventListener('progress', begin);
    video.removeEventListener('canplay', begin);
    video.removeEventListener('waiting', recoverGap);
    video.removeEventListener('stalled', recoverGap);
    video.removeEventListener('timeupdate', recoverGap);
    video.removeEventListener('progress', recoverGap);
    player.pause();
    player.unload();
    player.detachMediaElement();
    player.destroy();
  };
}
