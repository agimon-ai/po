import type { PoDirectEventBus, PoHubChannel, PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import { Context, Deferred, Effect, Exit } from 'effect';

import {
  VOICE_DICTATION_TYPE,
  type VoiceDictation,
  type VoiceDictationAck,
  type VoiceDictationResult,
} from '../../types/voiceDictation';

const ACK_TIMEOUT_MS = 5_000;
const MAX_WAITING = 4;
const runDictation = Effect.runPromiseWith(Context.empty());

type Registration = PoHubMediaRegistration;
interface Pending {
  readonly registration: Registration;
  readonly frame: VoiceDictation;
  readonly settled: Deferred.Deferred<VoiceDictationResult>;
  timer?: ReturnType<typeof setTimeout>;
}

export function sameDictationRegistration(a: Registration, b: Registration | undefined): boolean {
  return (
    b !== undefined &&
    a.hubConnectionId === b.hubConnectionId &&
    a.registrationId === b.registrationId &&
    a.registrationGeneration === b.registrationGeneration &&
    a.verifiedPrincipal === b.verifiedPrincipal &&
    a.originHostId === b.originHostId &&
    a.instanceId === b.instanceId &&
    a.logicalDeviceId === b.logicalDeviceId &&
    a.mediaConnectionId === b.mediaConnectionId
  );
}

/** One session generation. Only the head of each connection's queue is ever published. */
export class VoiceDictationDelivery {
  private readonly queues = new Map<string, Pending[]>();
  private seq = 0;
  private closed = false;

  constructor(
    private readonly sessionId: string,
    private readonly events: PoDirectEventBus | undefined,
    private readonly current: () => Registration | undefined,
  ) {}

  public failure(registration: Registration): Extract<VoiceDictationResult, { delivered: false }> | undefined {
    if (this.closed) return { delivered: false, reason: 'retired' };
    const live = this.current();
    if (sameDictationRegistration(registration, live)) return undefined;
    return {
      delivered: false,
      reason: live && live.hubConnectionId !== registration.hubConnectionId ? 'takeover' : 'registration_rotated',
    };
  }

  public deliver(registration: Registration, text: string): Promise<VoiceDictationResult> {
    const failure = this.failure(registration);
    if (failure) return Promise.resolve(failure);
    const key = registration.hubConnectionId;
    const queue = this.queues.get(key) ?? [];
    if (queue.length > MAX_WAITING) return Promise.resolve({ delivered: false, reason: 'dictation_delivery_busy' });
    const frame = {
      id: crypto.randomUUID(),
      seq: ++this.seq,
      registrationGeneration: registration.registrationGeneration,
      text,
    };
    const settled = Deferred.makeUnsafe<VoiceDictationResult>();
    this.queues.set(key, queue);
    queue.push({ registration: { ...registration }, frame, settled });
    if (queue.length === 1) this.advance(key, queue);
    return runDictation(Deferred.await(settled));
  }

  public acknowledge(registration: Registration, ack: VoiceDictationAck): boolean {
    const item = this.queues.get(registration.hubConnectionId)?.[0];
    if (!item || !sameDictationRegistration(item.registration, registration)) return false;
    return this.finish(
      item,
      ack,
      ack.delivered === false ? { delivered: false, reason: 'composer_unmounted' } : { delivered: true },
    );
  }

  public close(): void {
    this.closed = true;
    for (const [key, queue] of this.queues) this.advance(key, queue);
  }

  private advance(key: string, queue: Pending[]): void {
    const item = queue[0];
    if (!item) {
      this.queues.delete(key);
      return;
    }
    const failure = this.failure(item.registration);
    if (failure || !this.events) {
      this.finish(item, item.frame, failure ?? { delivered: false, reason: 'composer_unmounted' });
      return;
    }
    item.timer = setTimeout(
      () => this.finish(item, item.frame, { delivered: false, reason: 'dictation_ack_timeout' }),
      ACK_TIMEOUT_MS,
    );
    if (!this.publish(item, false))
      this.finish(item, item.frame, { delivered: false, reason: 'dictation_delivery_failed' });
  }

  private finish(item: Pending, ack: VoiceDictationAck, result: VoiceDictationResult): boolean {
    const key = item.registration.hubConnectionId;
    const queue = this.queues.get(key);
    if (
      queue?.[0] !== item ||
      item.frame.id !== ack.id ||
      item.frame.registrationGeneration !== ack.registrationGeneration
    )
      return false;
    const failure = this.failure(item.registration);
    queue.shift();
    if (item.timer !== undefined) {
      clearTimeout(item.timer);
      this.publish(item, true);
    }
    Deferred.doneUnsafe(item.settled, Exit.succeed(failure ?? result));
    this.advance(key, queue);
    return !failure;
  }

  private publish(item: Pending, clear: boolean): boolean {
    const { authorizeSessionOwner: _owner, ...registration } = item.registration;
    const { id, registrationGeneration } = item.frame;
    const payload = { registration, id, registrationGeneration, frame: clear ? undefined : item.frame };
    try {
      this.events?.publish(VOICE_DICTATION_TYPE, this.sessionId, payload, { retain: false });
      return true;
    } catch {
      // A fenced event bus may reject both the send and its cleanup. Never retry the transcript.
      return false;
    }
  }
}

export function createVoiceDictationChannel(): PoHubChannel {
  return {
    frameType: VOICE_DICTATION_TYPE,
    deliveryMode: 'targeted_ephemeral',
    perConnection: true,
    start(host) {
      const subscriptions = new Map<string, () => void>();
      return {
        payloadFor: () => undefined,
        sessionAdded({ sessionId }) {
          subscriptions.get(sessionId)?.();
          const latest = new Map<string, VoiceDictationAck>();
          subscriptions.set(
            sessionId,
            host.directEvents.subscribe(
              VOICE_DICTATION_TYPE,
              sessionId,
              (value) => {
                const { registration, id, registrationGeneration, frame } = (value ?? {}) as {
                  registration?: Registration;
                  id: string;
                  registrationGeneration: number;
                  frame?: VoiceDictation;
                };
                if (!registration || registration.registrationGeneration !== registrationGeneration || !id) return;
                const key = registration.hubConnectionId;
                if (!frame) {
                  const active = latest.get(key);
                  if (active?.id !== id || active.registrationGeneration !== registrationGeneration) return;
                  latest.delete(key);
                  if (host.mediaConnection?.(registration)?.canInteract?.(sessionId))
                    host.publishToConnection?.(key, sessionId, undefined, registration);
                  return;
                }
                if (
                  !host.mediaConnection?.(registration)?.canInteract?.(sessionId) ||
                  frame.id !== id ||
                  frame.registrationGeneration !== registrationGeneration ||
                  typeof frame.text !== 'string' ||
                  !Number.isSafeInteger(frame.seq)
                )
                  return;
                const wire: VoiceDictation = { id, registrationGeneration, seq: frame.seq, text: frame.text };
                latest.set(key, { id, registrationGeneration });
                host.publishToConnection?.(key, sessionId, wire, registration);
              },
              { replayLatest: false },
            ),
          );
        },
        sessionRemoved(id) {
          subscriptions.get(id)?.();
          subscriptions.delete(id);
        },
        close() {
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
        },
      };
    },
  };
}
