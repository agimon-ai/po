import {
  deviceLabelFor,
  clientDeviceLabelsFor,
  encodePoClientMetadata,
  isPoClientToken,
  normalizeClientDeviceName,
  poClientMetadataFrom,
  type PoClientMetadata,
} from '@agimon-ai/po-core/clientMetadata';
import {
  bindClientMetadata,
  refreshClientDeviceName as refreshIdentityDeviceName,
  createBrowserClientIdentity,
  type ClientIdentity,
} from '@agimon-ai/po-web-security/browser';
import { Deferred, Effect } from 'effect';

import { commitClientDevice } from '../../pwa/bundleCache';

let ready: Promise<ClientIdentity<PoClientMetadata>> | undefined;
let active: ClientIdentity<PoClientMetadata> | undefined;

export function currentClientMetadata(): PoClientMetadata {
  if (!active) throw new Error('Client identity is not ready.');
  return active.current();
}

/** Reuse the admitted host's HTTP capability, including its org or sealed channel. */
export async function refreshClientDeviceName(request: () => Promise<Response>): Promise<void> {
  await refreshIdentityDeviceName(await initializeClientIdentity(), request);
}

export function initializeClientIdentity(): Promise<ClientIdentity<PoClientMetadata>> {
  if (!ready) {
    const attempt = initialize().catch((error: unknown) => {
      if (ready === attempt) ready = undefined;
      active = undefined;
      throw error;
    });
    ready = attempt;
  }
  return ready;
}

async function initialize(): Promise<ClientIdentity<PoClientMetadata>> {
  const desktop = (
    window as Window & {
      poDesktop?: {
        identity?: {
          read(): Promise<{ metadata: PoClientMetadata; persistent: boolean }>;
          updateName(name: unknown, timestamp?: number): Promise<{ metadata: PoClientMetadata; persistent: boolean }>;
          onChange(listener: () => void): () => void;
        };
      };
    }
  ).poDesktop?.identity;
  if (desktop) {
    let state = await desktop.read();
    const listeners = new Set<() => void>();
    desktop.onChange(() => {
      void desktop.read().then((next) => {
        state = next;
        for (const listener of listeners) listener();
      });
    });
    active = {
      current: () => ({ ...state.metadata }),
      persistent: () => state.persistent,
      async updateName(name, timestamp) {
        state = await desktop.updateName(name, timestamp);
        for (const listener of listeners) listener();
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  } else {
    // Access to the storage properties themselves can throw in restricted contexts.
    const storage = (kind: 'localStorage' | 'sessionStorage') => ({
      getItem: (key: string) => window[kind].getItem(key),
      setItem: (key: string, value: string) => window[kind].setItem(key, value),
    });
    const claims = new Map<string, () => void>();
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) for (const release of claims.values()) release();
    };
    window.addEventListener('pagehide', onPageHide);
    try {
      active = await createBrowserClientIdentity<PoClientMetadata>({
        initial: {
          version: 1,
          deviceId: crypto.randomUUID(),
          clientKind: 'web',
          deviceName: deviceLabelFor(navigator.userAgent),
          ...clientDeviceLabelsFor(navigator.userAgent),
          nameUpdatedAt: Date.now(),
        },
        localStorage: storage('localStorage'),
        sessionStorage: storage('sessionStorage'),
        randomId: () => crypto.randomUUID(),
        isToken: isPoClientToken,
        normalizeName: normalizeClientDeviceName,
        now: Date.now,
        parse(value) {
          const result = poClientMetadataFrom({ preface: { poClient: value } });
          return result.status === 'ok'
            ? { ...result.metadata, ...clientDeviceLabelsFor(navigator.userAgent) }
            : undefined;
        },
        exclusive: (key, operation) => navigator.locks.request(key, operation),
        claimInstance: (id) =>
          Effect.runPromise(
            Effect.callback<boolean, unknown>((resume) => {
              let cancelled = false;
              void navigator.locks
                .request(`po.client.instance:${id}`, { ifAvailable: true }, async (lock) => {
                  if (!lock) {
                    resume(Effect.succeed(false));
                    return;
                  }
                  if (cancelled) return;
                  const released = Deferred.makeUnsafe<void>();
                  claims.set(id, () => {
                    Deferred.doneUnsafe(released, Effect.void);
                  });
                  resume(Effect.succeed(true));
                  try {
                    await Effect.runPromise(Deferred.await(released));
                  } finally {
                    claims.delete(id);
                  }
                })
                .catch((error: unknown) => resume(Effect.fail(error)));
              return Effect.sync(() => {
                cancelled = true;
                const release = claims.get(id);
                if (release) {
                  claims.delete(id);
                  release();
                }
              });
            }),
          ),
        onStorage(listener) {
          window.addEventListener('storage', listener);
          return () => window.removeEventListener('storage', listener);
        },
      });
    } catch (error) {
      window.removeEventListener('pagehide', onPageHide);
      throw error;
    }
  }
  const identity = active;
  bindClientMetadata(
    () => encodePoClientMetadata(identity.current()),
    (name, timestamp) => identity.updateName(name, timestamp),
  );
  const mirror = (): void => {
    void commitClientDevice(identity.current()).catch(() => {
      /* Optional mirror unavailable, page identity remains usable. */
    });
  };
  await commitClientDevice(identity.current()).catch(() => {
    /* IndexedDB may be disabled independently of page storage. */
  });
  identity.subscribe(mirror);
  return identity;
}
