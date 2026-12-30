import type { RemoteAccess } from '../remoteAccess';

export type RemoteTransport = 'tunnel' | 'relay';

/**
 * One `RemoteAccess` per transport over one shared store, addressed as a single `RemoteAccess`. Every call
 * goes to the instance the surrounding request selected through `within`, and to the tunnel when none did.
 */
export interface RemoteAccessRouter extends RemoteAccess {
  /** The instance a call made right now would reach, for work that outlives the request's async scope. */
  current(): RemoteAccess;
  /** Runs `action` so the router resolves to `transport`. */
  within<T>(transport: RemoteTransport, action: () => T): T;
  instance(transport: RemoteTransport): RemoteAccess;
  /** Turns every transport off. Each keeps its own teardown. */
  disableAll(): Promise<void>;
}
