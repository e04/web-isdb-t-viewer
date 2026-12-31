import { runDecoder } from '../decoder/pipeline.js';

import { loadDecoder } from '../decoder/wasm.js';

import { TransportPipeline } from '../transport/pipeline.js';

let ready, previous, pipeline, transportPort;
self.onmessage = async ({ data }) => {
  const startedAt = performance.timeOrigin + performance.now();
  const { sessionId, jobId, firstSample, options, buffer } = data;
  const send = (message, transfers = []) =>
    self.postMessage({ sessionId, jobId, firstSample, ...message }, transfers);
  try {
    const decoder = await (ready ??= loadDecoder());
    options.resume = !!(
      options.decode &&
      previous &&
      previous.sessionId === sessionId &&
      previous.end === firstSample &&
      previous.rate === options.sampleRate &&
      previous.offset === options.offset
    );
    const result = runDecoder(decoder, new Uint8Array(buffer), options, (stage) =>
      send({ type: 'progress', stage }),
    );
    previous = options.decode
      ? {
          sessionId,
          end: firstSample + buffer.byteLength / 2,
          rate: options.sampleRate,
          offset: options.offset,
        }
      : null;
    const transfers = [
      result.spectrum.x,
      result.spectrum.y,
      result.spectrum.frames,
      result.correlation,
      result.raw,
      result.points,
    ];
    if (result.transport && data.processTransport) {
      if (data.transportPort !== undefined) {
        transportPort?.close();
        transportPort = data.transportPort;
      }
      pipeline ??= new TransportPipeline();
      const { bytes, delivery } = pipeline.deliver(result.transport.bytes, transportPort);
      result.delivery = delivery;
      result.transport.bytes = bytes;
    }
    if (result.transport) transfers.push(result.transport.bytes);
    send(
      { startedAt, type: options.decode ? 'decoded' : 'monitored', result },
      transfers.map((view) => view.buffer),
    );
  } catch (error) {
    previous = null;
    send({ type: 'failure', error: error instanceof Error ? error.message : String(error) });
  }
};
