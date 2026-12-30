import type { ProtocolLink } from '@agimon-ai/po-contract';

import { observe, type ServerTelemetry } from '../services/serverTelemetry';
import { COMPLETION_SPAN_MIN_BYTES } from './packageApiServer';
import { recordCarrierFrameSend } from './wireMetrics';

const LARGE_FRAME_SIZE = 32 * 1024 * 1024;
/** A send this slow holds the event loop long enough to show up as a stall. */
const SLOW_FRAME_MS = 50;

/**
 * The sender may supply registered source metadata; the message itself stays opaque.
 */
export function reportingLargeFrames(
  link: ProtocolLink,
  notice: ((message: string) => void) | undefined,
  telemetry?: ServerTelemetry,
): ProtocolLink {
  return {
    send(message, source) {
      const started = performance.now();
      // Sealing and queueing on the socket run synchronously inside send.
      link.send(message);
      const durationMs = performance.now() - started;
      const size = message.byteLength;
      recordCarrierFrameSend(size, durationMs);
      if (size > LARGE_FRAME_SIZE) {
        const origin = source
          ? ` frame=${source.frame} contract=${source.contract}${source.method ? ` method=${source.method}` : ''} rootReplacement=${source.rootReplacement}`
          : '';
        notice?.(`large protocol message: encoded size ${size} (limit ${LARGE_FRAME_SIZE})${origin}`);
      }
      if (telemetry && (size >= COMPLETION_SPAN_MIN_BYTES || durationMs >= SLOW_FRAME_MS))
        observe(
          telemetry.recordTrace('po_server.protocol_frame', {
            frame_bytes: size,
            duration_ms: Math.round(durationMs),
          }),
          notice,
        );
    },
    onMessage: (listener) => link.onMessage(listener),
    onClose: (listener) => link.onClose(listener),
    close: (code, reason) => link.close(code, reason),
  };
}
