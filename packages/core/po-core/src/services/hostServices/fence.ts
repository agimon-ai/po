import type { PoApi, PoApiContext, PoApiHandler } from '../../schemas/packageApi';

type Endpoint = NonNullable<PoApiContext['sessionCommunication']>;
type Desktop = NonNullable<PoApiContext['computerUse']>;
type PresencePublisher = NonNullable<PoApiContext['publishVoicePresence']>;
const desktopOwners = new WeakMap<Desktop, PeerProfileLease>();
const profileOwners = new WeakMap<Endpoint, PeerProfileLease>();
const presenceOwners = new WeakMap<PresencePublisher, PeerProfileLease>();

/** Only the last writer may withdraw a profile, claim or voice presence, even across overlapping generations. */
export class PeerProfileLease {
  readonly #published = new Set<Endpoint>();

  readonly #claims = new Map<Desktop, { id: string; fast: boolean }>();

  readonly #presences = new Set<PresencePublisher>();

  recordClaim(desktop: Desktop, id: string, fast: boolean): void {
    desktopOwners.set(desktop, this);
    this.#claims.set(desktop, { id, fast });
  }

  clearClaim(desktop: Desktop, id: string, fast: boolean): void {
    const claim = this.#claims.get(desktop);
    if (claim?.id !== id || claim.fast !== fast) return;
    this.#claims.delete(desktop);
    if (desktopOwners.get(desktop) === this) desktopOwners.delete(desktop);
  }

  record(endpoint: Endpoint, profile: unknown): void {
    if (profile === undefined) {
      profileOwners.delete(endpoint);
      this.#published.delete(endpoint);
    } else {
      profileOwners.set(endpoint, this);
      this.#published.add(endpoint);
    }
  }

  recordPresence(publish: PresencePublisher, presence: unknown): void {
    if (presence === undefined) {
      presenceOwners.delete(publish);
      this.#presences.delete(publish);
    } else {
      presenceOwners.set(publish, this);
      this.#presences.add(publish);
    }
  }

  release(): void {
    // A retired package can no longer clear its own badge, so the host withdraws it.
    for (const publish of this.#presences) {
      if (presenceOwners.get(publish) !== this) continue;
      presenceOwners.delete(publish);
      publish(undefined);
    }
    this.#presences.clear();
    for (const [desktop, { id, fast }] of this.#claims) {
      if (desktopOwners.get(desktop) !== this) continue;
      desktopOwners.delete(desktop);
      if (fast) desktop.releaseFast?.(id);
      else desktop.releaseApproved?.(id);
    }
    this.#claims.clear();
    for (const endpoint of this.#published) {
      if (profileOwners.get(endpoint) !== this) continue;
      profileOwners.delete(endpoint);
      void endpoint.setPeerProfile?.(undefined);
    }
    this.#published.clear();
  }
}

function check(open: () => boolean) {
  if (!open()) throw new Error('Host activation ended.');
}

/** Plain identifiers and paths that grant no capability, so retired cleanup may still read them. */
const INERT_KEYS = new Set(['scope', 'sessionId', 'workspaceId', 'homeDirectory']);

/** Project onto a separate target so even frozen services can have their methods fenced. */
export function fenceHostContext(
  context: PoApiContext,
  open: () => boolean,
  profiles?: PeerProfileLease,
  lifecycle?: ApiLifecycle,
): PoApiContext {
  const seen = new WeakMap<object, object>();
  function wrap(value: unknown): unknown {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const prior = seen.get(value);
    if (prior) return prior;
    const facade = Object.create(null) as object;
    seen.set(value, facade);
    for (
      let source: object | null = value;
      source && source !== Object.prototype;
      source = Object.getPrototypeOf(source)
    ) {
      for (const key of Reflect.ownKeys(source)) {
        if (key === 'constructor' || Object.hasOwn(facade, key)) continue;
        // Cleanup can still read inert scope identifiers and the configured home after admission closes.
        const descriptor = Object.getOwnPropertyDescriptor(source, key);
        if (
          descriptor &&
          'value' in descriptor &&
          INERT_KEYS.has(String(key)) &&
          typeof descriptor.value === 'string'
        ) {
          Object.defineProperty(facade, key, { value: descriptor.value, enumerable: descriptor.enumerable });
          continue;
        }
        const peer =
          profiles && key === 'setPeerProfile' && value === context.sessionCommunication
            ? context.sessionCommunication
            : undefined;
        const desktop =
          profiles &&
          (key === 'claimApproved' || key === 'releaseApproved' || key === 'claimFast' || key === 'releaseFast') &&
          value === context.computerUse
            ? context.computerUse
            : undefined;
        const presence = key === 'publishVoicePresence' && value === context;
        let method: unknown;
        let fenced: unknown;
        Object.defineProperty(facade, key, {
          enumerable: Object.prototype.propertyIsEnumerable.call(source, key),
          get() {
            // Withdraw the optional setter entirely. Legacy abort listeners probe it before
            // clearing; a previously captured setter still rejects every retired call.
            if ((peer || presence || (desktop && (key === 'releaseApproved' || key === 'releaseFast'))) && !open())
              return undefined;
            check(open);
            const field: unknown = Reflect.get(value, key);
            if (typeof field !== 'function') return wrap(field);
            if (method !== field) {
              method = field;
              fenced = (...args: unknown[]) => {
                check(open);
                const result: unknown = Reflect.apply(field, value, args);
                if (desktop && typeof args[0] === 'string') {
                  if (key === 'claimApproved' || key === 'claimFast')
                    profiles?.recordClaim(desktop, args[0], key === 'claimFast');
                  else profiles?.clearClaim(desktop, args[0], key === 'releaseFast');
                }
                if (peer) profiles?.record(peer, args[0]);
                if (presence) profiles?.recordPresence(field as PresencePublisher, args[0]);
                if (
                  lifecycle?.watchBusy &&
                  key === 'register' &&
                  value === context.mediaArbitration &&
                  typeof result === 'function'
                ) {
                  const unwatch = lifecycle.watchBusy(args[0] as () => boolean);
                  return () => {
                    unwatch();
                    return result();
                  };
                }
                return result;
              };
            }
            return fenced;
          },
        });
      }
    }
    return facade;
  }
  return wrap(context) as PoApiContext;
}

export interface ApiLifecycle {
  registerRetire(retire: NonNullable<PoApiHandler['retire']>): () => void;
  onActivity(): void;
  watchBusy?(busy: () => boolean): () => void;
}

export function mediaIngress(api: PoApi, request: Request): boolean {
  if ((api.basePath !== 'voice' && api.basePath !== 'voice-media') || request.method !== 'POST') return false;
  const path = new URL(request.url).pathname;
  return (
    [
      '/client/connect',
      '/client/audio',
      '/control',
      '/host/capture/start',
      '/host/realtime/start',
      '/live/agent/admit',
    ].includes(path) ||
    path.startsWith('/client/realtime/') ||
    path.startsWith('/peer') ||
    path.startsWith('/manual/')
  );
}

/** Routed APIs mark activity inside their admission lease, not on a rejected request. */
export const tracksIngress = Symbol('tracksIngress');

/** API startup receives a distinct context supplied by the router, not host.context. */
export function fenceHostApi(
  api: PoApi,
  open: () => boolean,
  profiles?: PeerProfileLease,
  lifecycle?: ApiLifecycle,
): PoApi {
  return {
    ...api,
    start(context) {
      check(open);
      const handler = api.start(fenceHostContext(context, open, profiles, lifecycle));
      const retire = handler.retire?.bind(handler);
      const direct = lifecycle && !(tracksIngress in api);
      if (!handler.upgrade && !retire && !direct) return handler;
      const unregister = retire && lifecycle?.registerRetire(retire);
      return {
        fetch: (...args) => {
          if (direct && mediaIngress(api, args[0])) lifecycle.onActivity();
          return handler.fetch(...args);
        },
        ...(retire ? { retire } : {}),
        close() {
          unregister?.();
          handler.close();
        },
        ...(handler.upgrade
          ? {
              upgrade(request, socket) {
                check(open);
                handler.upgrade!(request, socket);
              },
            }
          : {}),
      };
    },
  };
}
