import type { ProtocolLink } from '@agimon-ai/po-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { reportingLargeFrames } from '../../../../src/server/largeFrameLink';
import type { ServerTelemetry } from '../../../../src/services/serverTelemetry';

function fixture() {
  const send = vi.fn<(message: Uint8Array) => void>();
  const link: ProtocolLink = { send, onMessage: vi.fn(), onClose: vi.fn(), close: vi.fn() };
  const notice = vi.fn<(message: string) => void>();
  const recordTrace = vi.fn(async () => undefined);
  const telemetry = { recordTrace } as unknown as ServerTelemetry;
  return { send, link, notice, recordTrace, wrapped: reportingLargeFrames(link, notice, telemetry) };
}

describe('large protocol messages', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes every message through and notices only oversized ones', () => {
    const f = fixture();
    const small = new Uint8Array(16);
    f.wrapped.send(small);
    expect(f.send).toHaveBeenCalledWith(small);
    expect(f.notice).not.toHaveBeenCalled();
    const large = new Uint8Array(33 * 1024 * 1024);
    f.wrapped.send(large, { frame: 's', contract: 'po.channels', rootReplacement: true });
    expect(f.send.mock.lastCall?.[0]).toBe(large);
    expect(f.notice).toHaveBeenLastCalledWith(
      'large protocol message: encoded size 34603008 (limit 33554432) frame=s contract=po.channels rootReplacement=true',
    );
  });

  it('records large messages by size and duration only', () => {
    const f = fixture();
    f.wrapped.send(new Uint8Array(4 * 1024 * 1024));
    expect(f.recordTrace).toHaveBeenCalledWith('po_server.protocol_frame', {
      frame_bytes: 4 * 1024 * 1024,
      duration_ms: expect.any(Number),
    });
  });

  it('records a slow send even when it is small', () => {
    const f = fixture();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 60));
    f.wrapped.send(new Uint8Array(8));
    expect(f.recordTrace).toHaveBeenCalledWith('po_server.protocol_frame', { frame_bytes: 8, duration_ms: 60 });
  });

  it('forwards listeners and close to the link', () => {
    const f = fixture();
    const listener = () => undefined;
    f.wrapped.onClose(listener);
    f.wrapped.close();
    expect(f.link.onClose).toHaveBeenCalledWith(listener);
    expect(f.link.close).toHaveBeenCalled();
  });
});
