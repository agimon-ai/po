import type { PoSessionDigestRequest, PoSessionInboxEntry } from '@agimon-ai/po-session';
import { afterEach, expect, it, vi } from 'vitest';

import { createInboxDigest } from '../../src/services/logbook';

afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  let idle = false;
  let rows: PoSessionInboxEntry[] = [];
  const digests: PoSessionDigestRequest[] = [];
  const digest = createInboxDigest({
    delayMs: 100,
    sessionId: 's1',
    delivery: {
      inbox: async () => rows,
      consume: async () => true,
      readmit: async () => undefined,
      stageDigest: async (request: PoSessionDigestRequest) => {
        digests.push(request);
        return { deliveryId: request.deliveryId };
      },
    } as never,
    idle: async () => idle,
    authorized: () => true,
    peerGroups: () => [],
    metadata: () => ({ customType: 'intercom_message' }),
    onError: (error: unknown) => {
      throw error;
    },
  } as never);
  const arrive = () => {
    rows = [
      {
        deliveryId: 'm1',
        senderKey: 'peer',
        recipientKey: 's1',
        kind: 'message',
        prompt: 'hello',
        delivery: 'followUp',
        metadata: { lane: 'queue' },
        state: 'admitted',
        consumed: false,
      } as PoSessionInboxEntry,
    ];
  };
  return { digest, digests, arrive, setIdle: (value: boolean) => (idle = value) };
}

it('stages what a compaction left waiting once note() runs after it completes', async () => {
  vi.useFakeTimers();
  const { digest, digests, arrive, setIdle } = setup();
  arrive();
  setIdle(true);
  digest.note();
  await vi.advanceTimersByTimeAsync(100);
  expect(digests.length).toBeGreaterThan(0);
  digest.close();
});

it('stages on settled() even when the session is not idle, as after an abort', async () => {
  const { digest, digests, arrive } = setup();
  arrive();
  await digest.settled();
  expect(digests).toHaveLength(1);
  digest.close();
});
