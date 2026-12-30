import { Effect, FiberMap, PubSub, Ref } from 'effect';

import { peerSessionReference } from '../peerTransport';
import type {
  DiscoveredSession,
  SessionDirectory,
  SessionDirectoryOptions,
  SessionPresenceFacts,
  SessionPresenceObservation,
} from './type';

const UNKNOWN_FACTS: SessionPresenceFacts = Object.freeze({
  reachability: 'unknown',
  runtime: 'unknown',
  activity: 'unknown',
  voice: Object.freeze({ eligible: 'unknown', readiness: 'unknown' }),
});

function keyOf(observation: Pick<SessionPresenceObservation, 'hostId' | 'sessionId'>): string {
  return peerSessionReference(observation.hostId, observation.sessionId);
}

function publicEntry(
  observation: SessionPresenceObservation,
  now: number,
  label: string | undefined,
  capabilities: readonly string[],
): DiscoveredSession {
  const freshUntil = observation.observedAt + observation.staleAfterMs;
  const fresh = now <= freshUntil;
  const facts: SessionPresenceFacts = fresh ? observation : UNKNOWN_FACTS;
  return Object.freeze({
    reference: keyOf(observation),
    ...(label === undefined ? {} : { label }),
    capabilities: Object.freeze([...capabilities]),
    hostIncarnation: observation.hostIncarnation,
    sessionIncarnation: observation.sessionIncarnation,
    sequence: observation.sequence,
    observedAt: observation.observedAt,
    freshUntil,
    fresh,
    reachability: facts.reachability,
    runtime: facts.runtime,
    activity: facts.activity,
    voice: Object.freeze({ ...facts.voice }),
  });
}

export const makeDirectoryScheduler = FiberMap.makeRuntime<never, symbol, never, void>();

/** In-memory authenticated presence cache. Restart deliberately forgets every observation. */
export function createSessionDirectory(options: SessionDirectoryOptions): SessionDirectory {
  const now = options.now ?? Date.now;
  const cache = Ref.makeUnsafe(new Map<string, SessionPresenceObservation>());
  const observations = Ref.getUnsafe(cache);
  let revision = 0;
  const snapshotRequired = new Set<string>();
  const subscribers = new Set<() => void>();

  const discover = async (
    callerReference: string,
    allowedReferences?: ReadonlySet<string>,
  ): Promise<readonly DiscoveredSession[]> => {
    const result: DiscoveredSession[] = [];
    // Snapshot first: authorization may await while observations change.
    for (const observation of Array.from(observations.values())) {
      const reference = keyOf(observation);
      if (allowedReferences && !allowedReferences.has(reference)) continue;
      const grant = await options.authorizeDiscovery(callerReference, observation);
      if (!grant || observations.get(reference) !== observation) continue;
      result.push(publicEntry(observation, now(), grant.label ?? observation.label, grant.capabilities));
    }
    return result.sort((left, right) => left.reference.localeCompare(right.reference));
  };
  const notify = (): void => {
    revision++;
    if (options.invalidations && options.schedule) PubSub.publishUnsafe(options.invalidations, undefined);
    else for (const invalidate of subscribers) invalidate();
  };

  return {
    observe(observation) {
      const key = keyOf(observation);
      const current = observations.get(key);
      if (snapshotRequired.has(observation.hostId)) return false;
      if (current?.hostIncarnation === observation.hostIncarnation) {
        if (current.sessionIncarnation === observation.sessionIncarnation && observation.sequence <= current.sequence)
          return false;
        if (observation.sequence !== current.sequence + 1) {
          snapshotRequired.add(observation.hostId);
          for (const [reference, candidate] of observations)
            if (candidate.hostId === observation.hostId)
              observations.set(reference, { ...candidate, ...UNKNOWN_FACTS, observedAt: now(), staleAfterMs: 0 });
          notify();
          return false;
        }
      }
      observations.set(key, Object.freeze({ ...observation, voice: Object.freeze({ ...observation.voice }) }));
      notify();
      return true;
    },
    replaceHostSnapshot(hostId, hostIncarnation, replacements) {
      if (
        replacements.some(
          (observation) => observation.hostId !== hostId || observation.hostIncarnation !== hostIncarnation,
        )
      ) {
        throw new TypeError('A presence snapshot must contain only the declared host incarnation.');
      }
      for (const [reference, observation] of observations)
        if (observation.hostId === hostId) observations.delete(reference);
      for (const observation of replacements)
        observations.set(
          keyOf(observation),
          Object.freeze({ ...observation, voice: Object.freeze({ ...observation.voice }) }),
        );
      snapshotRequired.delete(hostId);
      notify();
    },
    hostDisconnected(hostId) {
      for (const [reference, observation] of observations) {
        if (observation.hostId !== hostId) continue;
        observations.set(reference, { ...observation, reachability: 'unreachable' });
      }
      notify();
    },
    discover,
    async resolveDeliveryTarget(callerReference, reference) {
      const observation = observations.get(reference);
      if (!observation || !(await options.authorizeDiscovery(callerReference, observation))) return undefined;
      return observation === observations.get(reference) ? observation.deliveryTarget : undefined;
    },
    subscribe(callerReference, listener) {
      let active = true;
      let pending = false;
      let running = false;
      const push = async () => {
        const sessions = await discover(callerReference);
        if (active && !pending) listener(sessions);
      };
      const onError = (error: unknown) => options.onError?.(error);
      const drain = async () => {
        if (running) return;
        running = true;
        try {
          while (active && pending) {
            pending = false;
            await push().catch(onError);
          }
        } finally {
          running = false;
        }
      };
      const bus = options.invalidations;
      const worker =
        bus &&
        options.schedule?.(
          Symbol(),
          Effect.scoped(
            Effect.gen(function* () {
              const subscription = yield* PubSub.subscribe(bus);
              const read = Effect.promise(async () => {
                const at = revision;
                try {
                  const sessions = await discover(callerReference);
                  if (active && at === revision) listener(sessions);
                } catch (error) {
                  onError(error);
                }
              });
              yield* read;
              return yield* Effect.forever(PubSub.take(subscription).pipe(Effect.andThen(read)));
            }),
          ),
        );
      const invalidate = () => {
        pending = true;
        void drain();
      };
      if (!worker) {
        subscribers.add(invalidate);
        invalidate();
      }
      return () => {
        active = false;
        subscribers.delete(invalidate);
        worker?.interruptUnsafe();
      };
    },
  };
}

export type {
  DiscoveredSession,
  SessionActivityState,
  SessionDirectory,
  SessionDirectoryOptions,
  SessionDiscoveryGrant,
  SessionHostReachability,
  SessionPresenceFacts,
  SessionPresenceObservation,
  SessionRuntimeState,
  SessionVoiceReadiness,
} from './type';
