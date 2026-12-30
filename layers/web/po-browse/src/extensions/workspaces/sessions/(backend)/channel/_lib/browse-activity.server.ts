/**
 * The browsers each live session uses, for the Activity dock.
 *
 * Every 2 s it asks the session's live-view reader, published by the session root on the
 * direct event bus, for the pages owned by `po-<sessionId>`. The owner always comes from the
 * hub's session table, never from a client. Frames and snapshots are session methods.
 */
import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import type { PoHubChannel, PoHubChannelSource, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { Cause, Effect, Exit, Scope, Stream, SubscriptionRef } from 'effect';

import { DISMISS_IDENTITIES_EVENT, LIVE_VIEW_CLIENT_EVENT } from '../../../../../../constants/poBrowse';
import type { DaemonClient, SessionViewBrowser } from '../../../../../../services/daemonClient';
import {
  browseActivityChannelType,
  type BrowseActivityPayload,
  type BrowseIdentityState,
  type BrowseIdentityWire,
} from '../../../../../../types/webBrowseActivity';

/** A page used this recently makes its identity active (E: long enough to span one Po step). */
const ACTIVE_WINDOW_MS = 10_000;
const POLL_INTERVAL_MS = 2_000;

export interface BrowseActivityChannelOptions {
  /** One reader for every session; without it each session's root publishes its own. */
  client?: DaemonClient;
  intervalMs?: number;
  now?: () => number;
}

interface SessionState {
  scope: PoHubSessionScope;
  client: DaemonClient | undefined;
  unsubscribe: () => void;
  /** Last published list; undefined until the first poll lands. */
  identities: BrowseIdentityWire[] | undefined;
  /** Profile-backed identities seen live in this session, kept to show as asleep. */
  profiles: Map<string, BrowseIdentityWire>;
  /** When a person closed each identity; it stays out of `profiles` until used after that. */
  dismissed: Map<string, number>;
  /** Set when a poll goes unanswered after a list was published; cleared by the next answer. */
  stale: boolean;
  /** True while at least one authorized viewer is watching this session's browse_activity channel. */
  viewing: boolean;
  polling?: Scope.Closeable;
}

function isDaemonClient(value: unknown): value is DaemonClient {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as DaemonClient).listBrowsers === 'function' &&
    typeof (value as DaemonClient).fetchFrame === 'function'
  );
}

/** Folds the session's browsers into one identity list. */
export function identitiesFrom(
  browsers: readonly SessionViewBrowser[],
  now: number,
): { live: BrowseIdentityWire[]; profileIds: Set<string> } {
  const profileIds = new Set<string>();
  const live = browsers.map((browser): BrowseIdentityWire => {
    const id = browser.profileName ?? browser.id;
    if (browser.profileName) profileIds.add(id);
    const tabs = browser.pages.map((page) => ({
      id: page.id,
      title: page.title,
      url: page.url,
      current: page.current,
      lastAccessedAt: page.lastAccessedAt,
    }));
    const lastUsedAt = Math.max(browser.crashedAt ?? 0, ...tabs.map((tab) => tab.lastAccessedAt));
    const state: BrowseIdentityState =
      browser.crashedAt !== undefined ? 'crashed' : now - lastUsedAt < ACTIVE_WINDOW_MS ? 'active' : 'idle';
    return {
      id,
      name: browser.profileName ?? 'Temporary browser',
      state,
      window: browser.headless ? 'headless' : 'headed',
      profile: browser.profileName !== undefined,
      lastUsedAt,
      tabs,
    };
  });
  return { live, profileIds };
}

function payloadOf(session: SessionState): BrowseActivityPayload {
  return {
    identities: session.identities ?? [],
    ...(session.client?.contained ? { contained: true } : {}),
    ...(session.stale ? { stale: true } : {}),
  };
}

interface BrowseActivitySnapshot {
  readonly identities: BrowseIdentityWire[] | undefined;
  readonly stale: boolean;
  readonly contained: boolean;
}

function sameList(left: readonly BrowseIdentityWire[], right: readonly BrowseIdentityWire[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameSnapshot(left: BrowseActivitySnapshot, right: BrowseActivitySnapshot): boolean {
  return (
    left.contained === right.contained &&
    left.stale === right.stale &&
    ((left.identities === undefined && right.identities === undefined) ||
      (left.identities !== undefined && right.identities !== undefined && sameList(left.identities, right.identities)))
  );
}
export function createBrowseActivityChannel(options: BrowseActivityChannelOptions = {}): PoHubChannel {
  return {
    frameType: browseActivityChannelType,
    start(host) {
      const now = options.now ?? Date.now;
      const sessions = new Map<string, SessionState>();
      const activeViewers = new Set<string>();
      let closed = false;
      const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;

      const computeNext = (session: SessionState, browsers: SessionViewBrowser[]): BrowseIdentityWire[] => {
        const { live, profileIds } = identitiesFrom(browsers, now());
        for (const identity of live) {
          const dismissedAt = session.dismissed.get(identity.id);
          if (dismissedAt !== undefined) {
            if (identity.lastUsedAt <= dismissedAt) continue;
            session.dismissed.delete(identity.id);
          }
          if (profileIds.has(identity.id)) session.profiles.set(identity.id, identity);
        }
        const liveIds = new Set(live.map((identity) => identity.id));
        const asleep = [...session.profiles.values()]
          .filter((identity) => !liveIds.has(identity.id))
          .map((identity) => ({
            ...identity,
            state: 'asleep' as const,
            tabs: identity.tabs.map((tab) => ({ ...tab, current: false })),
          }));
        return [...live, ...asleep].sort((left, right) => left.id.localeCompare(right.id));
      };

      const stopSessionPolling = (session: SessionState): void => {
        const scope = session.polling;
        session.polling = undefined;
        if (scope) void runAtBoundary(Scope.close(scope, Exit.void));
      };

      // The viewer lifetime owns the SubscriptionRef stream, activity subscription, read, and
      // reconciliation schedule. Rebinding a reader invalidates even a provider that ignores abort.
      const startSessionPolling = (session: SessionState): void => {
        const client = session.client;
        if (!session.viewing || closed || !client || session.polling) return;
        const scope = Scope.makeUnsafe();
        session.polling = scope;
        const owner = 'po-' + session.scope.sessionId;
        const initial: BrowseActivitySnapshot = {
          identities: session.identities,
          stale: session.stale,
          contained: client.contained,
        };

        const program = Effect.gen(function* () {
          const ref = yield* SubscriptionRef.make(initial);
          let skipInitial = initial.identities !== undefined;
          const publisher = Stream.changesWith(SubscriptionRef.changes(ref), sameSnapshot).pipe(
            Stream.runForEach((snapshot) =>
              Effect.sync(() => {
                if (skipInitial) {
                  skipInitial = false;
                  if (sameSnapshot(snapshot, initial)) return;
                }
                if (closed || session.polling !== scope || snapshot.identities === undefined) return;
                host.publish(session.scope.sessionId, {
                  identities: snapshot.identities,
                  ...(snapshot.contained ? { contained: true } : {}),
                  ...(snapshot.stale ? { stale: true } : {}),
                });
              }),
            ),
          );
          yield* Effect.forkIn(publisher, scope, { startImmediately: true });

          const markStale = (): Effect.Effect<void> => {
            if (session.identities === undefined || session.stale) return Effect.void;
            session.stale = true;
            return SubscriptionRef.set(ref, {
              identities: session.identities,
              stale: true,
              contained: client.contained,
            });
          };

          const applyBrowsers = (browsers: SessionViewBrowser[] | undefined): Effect.Effect<void> => {
            if (browsers === undefined) return markStale();
            const next = computeNext(session, browsers);
            session.identities = next;
            session.stale = false;
            return SubscriptionRef.set(ref, {
              identities: next,
              stale: false,
              contained: client.contained,
            });
          };

          let wakeResolver: (() => void) | undefined;
          let dirty = false;

          const waitNext = (): Effect.Effect<void> =>
            Effect.callback<void>((resume) => {
              if (dirty) {
                dirty = false;
                resume(Effect.void);
                return;
              }
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                dirty = false;
                if (wakeResolver === finish) wakeResolver = undefined;
                clearTimeout(timer);
                resume(Effect.void);
              };
              wakeResolver = finish;
              const timer = setTimeout(finish, intervalMs);
              return Effect.sync(() => {
                done = true;
                if (wakeResolver === finish) wakeResolver = undefined;
                clearTimeout(timer);
              });
            });

          yield* Effect.acquireRelease(
            Effect.sync(() =>
              client.subscribeActivity?.(owner, () => {
                if (closed || session.polling !== scope) return;
                dirty = true;
                wakeResolver?.();
              }),
            ),
            (unsubscribe) => Effect.sync(() => unsubscribe?.()),
          );

          const readOnce = Effect.tryPromise({
            try: (signal) => client.listBrowsers(owner, signal),
            catch: (cause) => new Cause.UnknownError(cause),
          }).pipe(
            Effect.matchEffect({
              onFailure: () => {
                if (session.polling !== scope) return Effect.void;
                host.onNotice('browse activity poll failed for ' + session.scope.sessionId);
                return markStale();
              },
              onSuccess: (browsers) => (session.polling === scope ? applyBrowsers(browsers) : Effect.void),
            }),
          );

          while (session.polling === scope && !closed) {
            yield* readOnce;
            if (session.polling !== scope || closed) break;
            yield* waitNext();
          }
        }).pipe(Effect.scoped);

        void runAtBoundary(Effect.forkIn(program, scope, { startImmediately: true }));
      };

      const source: PoHubChannelSource = {
        payloadFor(scope) {
          const session = sessions.get(scope.sessionId);
          return session?.identities === undefined ? undefined : payloadOf(session);
        },
        viewerChanged(scope, active) {
          if (active) activeViewers.add(scope.sessionId);
          else activeViewers.delete(scope.sessionId);
          const session = sessions.get(scope.sessionId);
          if (session === undefined || session.viewing === active) return;
          session.viewing = active;
          if (active) startSessionPolling(session);
          else stopSessionPolling(session);
        },
        sessionAdded(scope) {
          if (sessions.has(scope.sessionId)) return;
          const session: SessionState = {
            scope,
            client: options.client,
            unsubscribe: () => undefined,
            identities: undefined,
            profiles: new Map(),
            dismissed: new Map(),
            stale: false,
            viewing: activeViewers.has(scope.sessionId),
          };
          sessions.set(scope.sessionId, session);
          const stopDismiss = host.directEvents.subscribe(DISMISS_IDENTITIES_EVENT, scope.sessionId, (value) => {
            if (!Array.isArray(value) || sessions.get(scope.sessionId) !== session) return;
            for (const id of value) {
              if (typeof id !== 'string') continue;
              session.profiles.delete(id);
              session.dismissed.set(id, now());
            }
            stopSessionPolling(session);
            startSessionPolling(session);
          });
          session.unsubscribe = stopDismiss;
          if (options.client === undefined) {
            const stopClient = host.directEvents.subscribe(
              LIVE_VIEW_CLIENT_EVENT,
              scope.sessionId,
              (value) => {
                if (!isDaemonClient(value) || sessions.get(scope.sessionId) !== session) return;
                stopSessionPolling(session);
                session.client = value;
                startSessionPolling(session);
              },
              { replayLatest: true },
            );
            session.unsubscribe = () => {
              stopDismiss();
              stopClient();
            };
          }
          if (session.viewing) startSessionPolling(session);
        },
        sessionRemoved(sessionId) {
          const session = sessions.get(sessionId);
          if (session !== undefined) {
            session.viewing = false;
            stopSessionPolling(session);
            session.unsubscribe();
          }
          sessions.delete(sessionId);
        },
        close() {
          closed = true;
          activeViewers.clear();
          for (const session of sessions.values()) {
            session.viewing = false;
            stopSessionPolling(session);
            session.unsubscribe();
          }
          sessions.clear();
        },
      };
      return source;
    },
  };
}

export default createBrowseActivityChannel;
