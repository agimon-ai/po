import type { PoApi, PoApiContext, PoApiHandler } from '../../schemas/packageApi';

type Endpoint = NonNullable<PoApiContext['sessionCommunication']>;
type Desktop = NonNullable<PoApiContext['computerUse']>;
type PresencePublisher = NonNullable<PoApiContext['publishVoicePresence']>;
const desktopOwners = new WeakMap<Desktop, PeerProfileLease>();
const profileOwners = new WeakMap<Endpoint, PeerProfileLease>();
const presenceOwners = new WeakMap<PresencePublisher, PeerProfileLease>();

/** Only the last writer may withdraw a profile, claim or voice presence, even across overlapping generations. */
export class PeerProfileLease {
  #published?: Set<Endpoint>;

  #claims?: Map<Desktop, { id: string; fast: boolean }>;

  #presences?: Set<PresencePublisher>;

  recordClaim(desktop: Desktop, id: string, fast: boolean): void {
    desktopOwners.set(desktop, this);
    (this.#claims ??= new Map()).set(desktop, { id, fast });
  }

  clearClaim(desktop: Desktop, id: string, fast: boolean): void {
    const claim = this.#claims?.get(desktop);
    if (claim?.id !== id || claim.fast !== fast) return;
    this.#claims?.delete(desktop);
    if (desktopOwners.get(desktop) === this) desktopOwners.delete(desktop);
  }

  record(endpoint: Endpoint, profile: unknown): void {
    if (profile === undefined) {
      profileOwners.delete(endpoint);
      this.#published?.delete(endpoint);
    } else {
      profileOwners.set(endpoint, this);
      (this.#published ??= new Set()).add(endpoint);
    }
  }

  recordPresence(publish: PresencePublisher, presence: unknown): void {
    if (presence === undefined) {
      presenceOwners.delete(publish);
      this.#presences?.delete(publish);
    } else {
      presenceOwners.set(publish, this);
      (this.#presences ??= new Set()).add(publish);
    }
  }

  release(): void {
    // A retired package can no longer clear its own badge, so the host withdraws it.
    if (this.#presences)
      for (const publish of this.#presences) {
        if (presenceOwners.get(publish) !== this) continue;
        presenceOwners.delete(publish);
        publish(undefined);
      }
    this.#presences = undefined;
    if (this.#claims)
      for (const [desktop, { id, fast }] of this.#claims) {
        if (desktopOwners.get(desktop) !== this) continue;
        desktopOwners.delete(desktop);
        if (fast) desktop.releaseFast?.(id);
        else desktop.releaseApproved?.(id);
      }
    this.#claims = undefined;
    if (this.#published)
      for (const endpoint of this.#published) {
        if (profileOwners.get(endpoint) !== this) continue;
        profileOwners.delete(endpoint);
        void endpoint.setPeerProfile?.(undefined);
      }
    this.#published = undefined;
  }
}

function check(open: () => boolean) {
  if (!open()) throw new Error('Host activation ended.');
}

/** Plain identifiers and paths that grant no capability, so retired cleanup may still read them. */
const INERT_KEYS = new Set(['scope', 'sessionId', 'workspaceId', 'homeDirectory']);

// Templates contain no authority or values. Only the exact installed member can dispatch,
// and only through the receiver's own generation. Bound arbitrary plugin-defined keys.
const receivers = new WeakMap<object, (key: PropertyKey) => unknown>();
const templates = new Map<PropertyKey, PropertyDescriptor[]>();
function accessor(key: PropertyKey, enumerable: boolean) {
  let pair = templates.get(key);
  if (!pair) {
    pair = [];
    if (templates.size >= 512) templates.clear();
    templates.set(key, pair);
  }
  return (pair[Number(enumerable)] ??= {
    enumerable,
    get: Object.freeze(function getMember(this: object) {
      const read = receivers.get(this);
      if (read && Object.hasOwn(this, key)) return read(key);
      // Object.create(context) inherits the original facade's authority, never the child's.
      if (this && !read && !Object.hasOwn(this, key)) {
        const parent: object | null = Object.getPrototypeOf(this);
        const inherited = parent && receivers.get(parent);
        if (parent && inherited && Object.getOwnPropertyDescriptor(parent, key)?.get === getMember)
          return inherited(key);
      }
      throw new TypeError('Invalid host receiver.');
    }),
  });
}

// A mutable plain context can withdraw an optional member or replace an inert snapshot.
// Prototype-backed services fall back to the full walk on subsequent reads.
function compatible(value: object, facade: object, keys: PropertyKey[]) {
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) return false;
  const current = Reflect.ownKeys(value);
  if (current.length !== keys.length) return false;
  for (let i = 0; i < current.length; i++) {
    const key = current[i]!;
    if (
      key !== keys[i] ||
      Object.prototype.propertyIsEnumerable.call(value, key) !== Object.prototype.propertyIsEnumerable.call(facade, key)
    )
      return false;
    if (INERT_KEYS.has(String(key))) {
      const field: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
      if ((typeof field === 'string' ? field : undefined) !== Object.getOwnPropertyDescriptor(facade, key)?.value)
        return false;
    }
  }
  return true;
}

/** Project onto a separate target so even frozen services can have their methods fenced. */
export function fenceHostContext(
  context: PoApiContext,
  open: () => boolean,
  profiles?: PeerProfileLease,
  lifecycle?: ApiLifecycle,
): PoApiContext {
  return projectContext(context, open, profiles, lifecycle)();
}

/** Own this cache at the generation and profile lease boundary, never at the router. */
export function contextFence(open: () => boolean, profiles?: PeerProfileLease, lifecycle?: ApiLifecycle) {
  let roots: WeakMap<PoApiContext, () => PoApiContext> | undefined;
  return (context: PoApiContext) => {
    roots ??= new WeakMap();
    let view = roots.get(context);
    if (!view) {
      view = projectContext(context, open, profiles, lifecycle);
      roots.set(context, view);
    }
    return view();
  };
}
function projectContext(
  context: PoApiContext,
  open: () => boolean,
  profiles?: PeerProfileLease,
  lifecycle?: ApiLifecycle,
) {
  const seen = new WeakMap<object, { facade: object; keys: PropertyKey[] | undefined; plain: boolean }>();
  function wrap(value: unknown): unknown {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const prior = seen.get(value);
    if (prior && (!prior.keys || (prior.plain && compatible(value, prior.facade, prior.keys)))) return prior.facade;
    // Keep the null prototype, but let V8 share descriptor shapes instead of a dictionary per facade.
    const facade = Object.setPrototypeOf({}, null);
    const proto: unknown = Object.getPrototypeOf(value);
    const plain = proto === null || proto === Object.prototype;
    const keys = Reflect.ownKeys(value);
    for (
      let source: object | null = value;
      source && source !== Object.prototype;
      source = Object.getPrototypeOf(source)
    ) {
      for (const key of source === value ? keys : Reflect.ownKeys(source)) {
        if (key === 'constructor' || Object.hasOwn(facade, key)) continue;
        const enumerable = Object.prototype.propertyIsEnumerable.call(source, key);
        if (INERT_KEYS.has(String(key))) {
          const field: unknown = Object.getOwnPropertyDescriptor(source, key)?.value;
          if (typeof field === 'string') {
            Object.defineProperty(facade, key, { enumerable, value: field });
            continue;
          }
        }
        Object.defineProperty(facade, key, accessor(key, enumerable));
      }
    }
    Object.preventExtensions(facade);
    seen.set(value, { facade, plain, keys: plain && Object.isFrozen(value) ? undefined : keys });
    // Capture lease roles at projection time, before a later withdrawal or replacement.
    const peer =
      profiles && Object.hasOwn(facade, 'setPeerProfile') && value === context.sessionCommunication
        ? context.sessionCommunication
        : undefined;
    const computer =
      profiles &&
      (Object.hasOwn(facade, 'claimApproved') ||
        Object.hasOwn(facade, 'releaseApproved') ||
        Object.hasOwn(facade, 'claimFast') ||
        Object.hasOwn(facade, 'releaseFast')) &&
      value === context.computerUse
        ? context.computerUse
        : undefined;
    let methods: Map<PropertyKey, { method: unknown; fenced: unknown }> | undefined;
    receivers.set(facade, (key) => {
      const desktop =
        key === 'claimApproved' || key === 'releaseApproved' || key === 'claimFast' || key === 'releaseFast'
          ? computer
          : undefined;
      const endpoint = key === 'setPeerProfile' ? peer : undefined;
      const presence = key === 'publishVoicePresence' && value === context;
      // Withdraw the optional setter entirely. Legacy abort listeners probe it before
      // clearing; a previously captured setter still rejects every retired call.
      if ((endpoint || presence || (desktop && (key === 'releaseApproved' || key === 'releaseFast'))) && !open())
        return undefined;
      check(open);
      const field: unknown = Reflect.get(value, key);
      if (typeof field !== 'function') return wrap(field);
      const priorMethod = methods?.get(key);
      if (priorMethod?.method === field) return priorMethod.fenced;
      const fenced = (...args: unknown[]) => {
        check(open);
        const result: unknown = Reflect.apply(field, value, args);
        if (desktop && typeof args[0] === 'string') {
          if (key === 'claimApproved' || key === 'claimFast')
            profiles?.recordClaim(desktop, args[0], key === 'claimFast');
          else profiles?.clearClaim(desktop, args[0], key === 'releaseFast');
        }
        if (endpoint) profiles?.record(endpoint, args[0]);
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

      (methods ??= new Map()).set(key, { method: field, fenced });
      return fenced;
    });
    return facade;
  }
  return () => wrap(context) as PoApiContext;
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
