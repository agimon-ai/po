import { type Context, withoutAbortSignal } from '@agimon-ai/po-contract/context';
import { Effect, PubSub, Stream, SubscriptionRef } from 'effect';

import { OverloadError } from '../../dataTypes/sessionErrors';
import type { InboxState } from '../harness/inbox';
import type { LiveState } from '../harness/live';
import type { Harness } from '../harness/types';
import type { ConversationView } from '../harness/view';
import type { ConversationId } from '../session/types';
import { type AgentEvent, live, translate } from './events';
import type { AgentCommitBatch, AgentResync, ConversationTransport, ControlSubscriberOptions } from './type';

/** Batches a follower's bus keeps per conversation before it slides out the oldest. */
export const FOLLOWER_BUFFER = 256;
/** Newest entries a `resync` batch carries; older ones are paged with the transcript reader. */
export const RESYNC_ENTRY_LIMIT = 100;
/** Bytes counted per event when a batch cannot be serialized to measure it. */
const FALLBACK_EVENT_BYTES = 256;
const FOLLOWER_BYTES = 512 * 1024;
const encoder = new TextEncoder();
const exactBytes = (value: unknown): number => encoder.encode(JSON.stringify(value)).byteLength;
/**
 * How far past its soft limits a control subscriber may fall before it is quarantined: the soft limit already asked
 * its owner to stop the work feeding it, so this many times the limit means the listener itself is stuck.
 */
export const CONTROL_HARD_LIMIT_FACTOR = 2;

/** What a picture counts for in a queue. Every event that mentions it shares one copy, so its size is not backlog. */
const SHARED_IMAGE_BYTES = 16 * 1024;
/** Anything smaller is counted exactly, so ordinary events are measured only once. */
const EXACT_BYTES = 256 * 1024;

function sharedImage(this: unknown, key: string, value: unknown): unknown {
  return key === 'data' &&
    typeof value === 'string' &&
    value.length > SHARED_IMAGE_BYTES &&
    (this as { type?: unknown }).type === 'image'
    ? value.slice(0, SHARED_IMAGE_BYTES)
    : value;
}

/**
 * Size of a value waiting in a delivery queue. One tool result with a large screenshot is announced several times
 * at once; counting the picture each time looks like a stuck listener and cancels the answer.
 */
export function queuedBytes(value: unknown): number {
  const exact = encoder.encode(JSON.stringify(value)).byteLength;
  return exact <= EXACT_BYTES ? exact : encoder.encode(JSON.stringify(value, sharedImage)).byteLength;
}

function estimateBytes(events: readonly AgentEvent[], measure = exactBytes): number {
  try {
    return measure(events);
  } catch {
    // A batch that does not serialize is still counted, roughly, so the soft limits keep working.
    return events.length * FALLBACK_EVENT_BYTES;
  }
}

function inboxOf(view: ConversationView): InboxState | undefined {
  return view.docs['pi.inbox'] as InboxState | undefined;
}

/**
 * Open the agent event transport of one conversation. Publication runs synchronously inside the Harness's commit
 * observer and never waits for a subscriber: control subscribers drain their own queues, and followers read a
 * per-conversation sliding bus, so a slow consumer cannot block the writer or evict another conversation's batches.
 */
export async function openConversationTransport(
  harness: Pick<Harness, 'observeConversation'>,
  conversationId: ConversationId,
  context: Context,
): Promise<ConversationTransport> {
  // Only the bus owns the payloads. Clear old slots under byte pressure without retaining already-read batches.
  type Slot = { batch: AgentCommitBatch | undefined };
  const bus = Effect.runSync(PubSub.sliding<Slot>(FOLLOWER_BUFFER));
  const slots: { ref: WeakRef<Slot>; size: number }[] = [];
  let followerBytes = 0;
  const liveRef = Effect.runSync(SubscriptionRef.make<LiveState | undefined>(undefined));
  const inboxRef = Effect.runSync(SubscriptionRef.make<InboxState | undefined>(undefined));
  const controls = new Set<(batch: AgentCommitBatch, size: number) => void>();
  const drains = new Set<() => Promise<void>>();
  let current: ConversationView | undefined;
  let run: ReturnType<typeof translate>['run'];
  let publicationSeq = 0;
  let conversationSeq = 0;

  const publish = (view: ConversationView, events: AgentEvent[], commitContext: Context): void => {
    publicationSeq++;
    conversationSeq++;
    const lastEntryId = view.entries.at(-1)?.id ?? view.before;
    const batch: AgentCommitBatch = {
      publicationSeq,
      conversationSeq,
      conversationId,
      context: withoutAbortSignal(commitContext),
      events,
      ...(lastEntryId === undefined ? {} : { lastEntryId }),
    };
    const size = estimateBytes(events);
    const queued = size <= EXACT_BYTES ? size : estimateBytes(events, queuedBytes);
    for (const offer of controls) offer(batch, queued);
    while (slots.length && (followerBytes + size > FOLLOWER_BYTES || slots.length >= FOLLOWER_BUFFER)) {
      const oldest = slots.shift()!;
      followerBytes -= oldest.size;
      const slot = oldest.ref.deref();
      if (slot) slot.batch = undefined;
    }
    const slot = { batch: size <= FOLLOWER_BYTES ? batch : undefined };
    PubSub.publishUnsafe(bus, slot);
    if (slot.batch && PubSub.sizeUnsafe(bus) > 0) {
      slots.push({ ref: new WeakRef(slot), size });
      followerBytes += size;
    }
  };

  const observation = await harness.observeConversation(
    conversationId,
    {
      advance: (call, commitContext) => {
        if (call.kind !== 'value' || current === undefined) return;
        const before = current;
        current = call.value;
        Effect.runSync(SubscriptionRef.set(liveRef, live(current)));
        Effect.runSync(SubscriptionRef.set(inboxRef, inboxOf(current)));
        const translated = translate(before, call.value, call.ops, run);
        run = translated.run;
        if (translated.events.length > 0) publish(current, translated.events, commitContext);
      },
      end: () => {},
    },
    context,
  );
  current = observation.value;
  run = live(current).run?.inputs;
  Effect.runSync(SubscriptionRef.set(liveRef, live(current)));
  Effect.runSync(SubscriptionRef.set(inboxRef, inboxOf(current)));
  // The observation's detach is an arrow function; do not bind the initial view into close().
  const detach = observation.detach.bind(undefined);

  const resync = (): AgentResync => {
    const entries = current?.entries ?? [];
    return {
      live: current === undefined ? undefined : live(current),
      inbox: current === undefined ? undefined : inboxOf(current),
      entries: entries.slice(-RESYNC_ENTRY_LIMIT),
      truncated: entries.length > RESYNC_ENTRY_LIMIT || current?.before !== undefined,
    };
  };

  return {
    predecessorId: current.entries.at(-1)?.id ?? current.before,
    live: liveRef,
    inbox: inboxRef,
    subscribeControl(listener, report, options?: ControlSubscriberOptions) {
      // ponytail: a promise chain, not an Effect fiber: delivery stays on microtasks, so a batch is handled before
      // callers awaiting the same commit resume (the Effect scheduler can yield to a macrotask first).
      let chain: Promise<void> = Promise.resolve();
      let depth = 0;
      const budget = options?.queueBudget ?? { used: 0 };
      let overloaded = false;
      let quarantined = false;
      const hardDepth =
        options?.maxQueueDepth === undefined ? undefined : options.maxQueueDepth * CONTROL_HARD_LIMIT_FACTOR;
      const hardBytes = options?.maxQueueBytes ?? 8 * 1024 * 1024;
      const offer = (batch: AgentCommitBatch, size: number): void => {
        const bytes = budget.used;
        const overHard = (hardDepth !== undefined && depth + 1 > hardDepth) || bytes + size > hardBytes;
        // Only a backlog means the listener is stuck; one large batch to an idle listener is still delivered.
        if (depth > 0 && overHard) {
          // Stop new admissions, but preserve ordered delivery of every already admitted control batch.
          if (!overloaded) options?.onQueueOverload?.({ depth: depth + 1, estimatedBytes: bytes + size });
          quarantined = true;
          controls.delete(offer);
          report(
            new OverloadError({
              message: `A control subscriber stopped draining at ${depth} queued batches (${bytes} bytes); it gets no more batches.`,
              depth,
              estimatedBytes: bytes,
            }),
          );
          return;
        }
        depth++;
        // A lone oversized batch is direct work, never a backlog. Release its reservation before downstream admission.
        const reserved = overHard ? 0 : size;
        budget.used += reserved;
        if (
          !overloaded &&
          ((options?.maxQueueDepth !== undefined && depth > options.maxQueueDepth) ||
            (depth > 1 && budget.used > hardBytes / CONTROL_HARD_LIMIT_FACTOR))
        ) {
          overloaded = true;
          options?.onQueueOverload?.({ depth, estimatedBytes: budget.used });
        }
        chain = chain
          .then(() => {
            budget.used -= reserved;
            return listener(batch);
          })
          .catch((error: unknown) => report(error))
          .finally(() => {
            depth = Math.max(0, depth - 1);
            if (depth === 0) overloaded = false;
          });
      };
      controls.add(offer);
      const stop = async (): Promise<void> => {
        controls.delete(offer);
        drains.delete(stop);
        // A quarantined listener may never settle; waiting for it would hang close().
        if (!quarantined) await chain;
      };
      drains.add(stop);
      return stop;
    },
    subscribeFollower() {
      const start = conversationSeq;
      return Stream.fromPubSub(bus).pipe(
        Stream.mapAccum(
          () => start,
          (last: number, { batch }: Slot) => {
            if (last >= conversationSeq || (batch && batch.conversationSeq <= last)) return [last, []] as const;
            if (batch?.conversationSeq === last + 1) return [batch.conversationSeq, [batch]] as const;
            // One current snapshot replaces every stale slot through this revision.
            const lastEntryId = current?.entries.at(-1)?.id ?? current?.before;
            const snapshot: AgentCommitBatch = {
              ...(lastEntryId === undefined ? {} : { lastEntryId }),
              conversationId,
              conversationSeq,
              publicationSeq,
              context: withoutAbortSignal(context),
              events: [],
              resync: resync(),
            };
            return [conversationSeq, [snapshot]] as const;
          },
        ),
      );
    },
    async close() {
      detach();
      Effect.runSync(PubSub.shutdown(bus));
      await Promise.all([...drains].map((stop) => stop()));
    },
  };
}
