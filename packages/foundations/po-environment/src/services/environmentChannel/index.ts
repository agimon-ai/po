import type { PoHubChannel } from '@agimon-ai/po-core/hubChannel';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect, Exit, Semaphore } from 'effect';

import { EnvironmentError } from '../../dataTypes/environmentStoreErrors';
import { ENVIRONMENT_SESSION_CHANNEL, type EnvironmentSessionView } from '../../types/environmentSettings';
import type { EnvironmentStore } from '../environmentStore';
const UNAVAILABLE = 'Environments are unavailable on this Po server.';

/** Read-only mirror. Only mounted, authorized session methods can switch. */
export function createEnvironmentChannel(
  store: () => EnvironmentStore | undefined,
  invocation: typeof PoInvocation.Service,
  subscribe: EnvironmentStore['subscribe'] = (listener) => store()?.subscribe(listener) ?? (() => {}),
): PoHubChannel {
  return {
    frameType: ENVIRONMENT_SESSION_CHANNEL,
    perConnection: true,
    start(host) {
      const tracked = new Set<string>();
      type Snapshot = { view: EnvironmentSessionView; hostIdentity?: string };
      const latest = new Map<string, Snapshot>();
      const reads = new Map<string, AbortController>();
      const slots = Semaphore.makeUnsafe(8);
      let closed = false;
      async function viewFor(sessionId: string, signal: AbortSignal): Promise<Snapshot> {
        const source = store();
        if (!source) return { view: { profiles: [], error: UNAVAILABLE } };
        try {
          const read = Effect.tryPromise({
            try: (abort) => source.resolveView(sessionId, abort),
            catch: () => new EnvironmentError('unavailable', UNAVAILABLE),
          });
          const exit = await invocation.runExit(slots.withPermits(1)(read), { signal });
          if (Exit.isFailure(exit)) return { view: { profiles: [], error: UNAVAILABLE } };
          const { effective, snapshot, hostIdentity } = exit.value;
          return {
            hostIdentity,
            view: {
              active: effective.profile,
              source: effective.source,
              generation: effective.generation,
              default: snapshot.default,
              profiles: [...snapshot.profiles],
            },
          };
        } catch {
          // Storage detail stays on the server; the page shows a fixed message and keeps working.
          return { view: { profiles: [], error: UNAVAILABLE } };
        }
      }

      async function publish(sessionId: string): Promise<void> {
        // Discard reads superseded by another commit or a session removal.
        reads.get(sessionId)?.abort();
        const token = new AbortController();
        reads.set(sessionId, token);
        const snapshot = await viewFor(sessionId, token.signal);
        if (closed || reads.get(sessionId) !== token) return;
        reads.delete(sessionId);
        const previous = latest.get(sessionId)?.view.generation;
        const next = snapshot.view.generation;
        if (previous !== undefined && next !== undefined && next < previous) return;
        latest.set(sessionId, snapshot);
        host.publish(sessionId, snapshot.view);
      }

      // Po asks payloadFor again for each connection after every publish, so publishing on each ask loops forever.
      function track(sessionId: string): void {
        if (closed || tracked.has(sessionId)) return;
        tracked.add(sessionId);
        void publish(sessionId);
      }

      const unsubscribe = subscribe(() => {
        for (const sessionId of tracked) void publish(sessionId);
      });

      return {
        payloadFor(scope, connection) {
          track(scope.sessionId);
          const { view, hostIdentity } = latest.get(scope.sessionId) ?? {};
          if (!view || !view.active || !hostIdentity || !connection?.canInteract?.(scope.sessionId))
            return view ?? { profiles: [] };
          const actor = connection.humanActor;
          if (!actor && !connection.isHostOwner) return view;
          const person = actor?.kind === 'member' ? actor : actor?.person;
          // Keep caller identity out of the shared channel payload. The scope is
          // only a correlation key; the hub still authorizes every receipt read.
          const recoveryScope = JSON.stringify([hostIdentity, actor?.kind ?? 'host', person?.issuer, person?.subject]);
          return { ...view, recoveryScope };
        },
        sessionAdded(scope) {
          track(scope.sessionId);
        },
        sessionRemoved(sessionId) {
          tracked.delete(sessionId);
          latest.delete(sessionId);
          reads.get(sessionId)?.abort();
          reads.delete(sessionId);
        },
        close() {
          closed = true;
          for (const read of reads.values()) read.abort();
          reads.clear();
          unsubscribe();
        },
      };
    },
  };
}
