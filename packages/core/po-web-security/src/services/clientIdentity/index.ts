import type { BrowserIdentityOptions, ClientIdentity, ClientIdentityOptions, IdentityRecord } from './type';

let metadataProvider: (() => string | undefined) | undefined;
let nameUpdater: ((name: unknown, timestamp: number) => Promise<void>) | undefined;

/** The shell binds its current encoded metadata, keeping the codec out of this package. */
export function bindClientMetadata(
  provider: () => string | undefined,
  updateName?: (name: unknown, timestamp: number) => Promise<void>,
): () => void {
  metadataProvider = provider;
  nameUpdater = updateName;
  return () => {
    if (metadataProvider === provider) {
      metadataProvider = undefined;
      nameUpdater = undefined;
    }
  };
}

/** Cache a canonical name through the owning shell, without importing its identity codec. */
export async function updateClientDeviceName(name: unknown, timestamp: number): Promise<void> {
  if (!nameUpdater) throw new Error('Client identity name updates are unavailable.');
  await nameUpdater(name, timestamp);
}

export function clientMetadata(): string | undefined {
  return metadataProvider?.();
}

/** Registry names are display-only. Only a valid canonical record for this device is cached. */
export async function refreshClientDeviceName<T extends IdentityRecord>(
  identity: ClientIdentity<T>,
  request: () => Promise<Response>,
): Promise<void> {
  const response = await request();
  if (response.status === 404) return;
  if (!response.ok) throw new Error(`Client device refresh failed (${response.status}).`);
  const value: unknown = await response.json();
  if (typeof value !== 'object' || value === null || !('devices' in value) || !Array.isArray(value.devices)) return;
  const own: unknown = value.devices.find(
    (device: unknown) =>
      typeof device === 'object' &&
      device !== null &&
      'deviceId' in device &&
      device.deviceId === identity.current().deviceId,
  );
  if (typeof own !== 'object' || own === null || !('deviceName' in own) || !('nameUpdatedAt' in own)) return;
  if (
    typeof own.deviceName !== 'string' ||
    typeof own.nameUpdatedAt !== 'number' ||
    !Number.isSafeInteger(own.nameUpdatedAt) ||
    own.nameUpdatedAt < 0
  )
    return;
  await identity.updateName(own.deviceName, own.nameUpdatedAt);
}

const DEVICE_KEY = 'po.client.device.v1';
const INSTANCE_KEY = 'po.client.instance.v1';

/** Storage failures explicitly degrade to one in-memory identity, never an auth identity. */
export async function createClientIdentity<T extends IdentityRecord>(
  options: ClientIdentityOptions<T>,
): Promise<ClientIdentity<T>> {
  let current = { ...options.initial };
  let persistent = true;
  const listeners = new Set<() => void>();
  try {
    await options.exclusive(async () => {
      const saved = options.parse(await options.read());
      if (saved) current = { ...saved, ...(current.instanceId ? { instanceId: current.instanceId } : {}) };
      else {
        const { instanceId: _instanceId, ...device } = current;
        await options.write(device as T);
      }
    });
  } catch {
    persistent = false;
  }
  return {
    current: () => ({ ...current }),
    persistent: () => persistent,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async updateName(value, timestamp) {
      const name = options.normalizeName(value);
      if (!name) throw new Error('Enter a device name from 1 to 64 characters.');
      const updatedAt = timestamp ?? Math.max(options.now(), current.nameUpdatedAt + 1);
      if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) throw new Error('Invalid device name timestamp.');
      if (updatedAt < current.nameUpdatedAt || (updatedAt === current.nameUpdatedAt && name === current.deviceName))
        return;
      const update = async (): Promise<void> => {
        const saved = options.parse(await options.read());
        if (saved && saved.deviceId === current.deviceId && saved.nameUpdatedAt > current.nameUpdatedAt) {
          current = { ...current, deviceName: saved.deviceName, nameUpdatedAt: saved.nameUpdatedAt };
        }
        if (updatedAt < current.nameUpdatedAt || (updatedAt === current.nameUpdatedAt && name === current.deviceName))
          return;
        const next = { ...current, deviceName: name, nameUpdatedAt: updatedAt };
        const { instanceId: _instanceId, ...device } = next;
        await options.write(device as T);
        current = next;
      };
      if (persistent) {
        try {
          await options.exclusive(update);
        } catch {
          persistent = false;
          current = { ...current, deviceName: name, nameUpdatedAt: updatedAt };
        }
      } else current = { ...current, deviceName: name, nameUpdatedAt: updatedAt };
      for (const listener of listeners) listener();
    },
  };
}

export async function createBrowserClientIdentity<T extends IdentityRecord>(
  options: BrowserIdentityOptions<T>,
): Promise<ClientIdentity<T> & { dispose(): void }> {
  let instanceId = options.randomId();
  let sessionPersistent = true;
  try {
    const inherited = options.sessionStorage.getItem(INSTANCE_KEY);
    if (options.isToken(inherited) && inherited && (await options.claimInstance(inherited))) instanceId = inherited;
    else if (!(await options.claimInstance(instanceId))) throw new Error('The tab identity could not be claimed.');
    options.sessionStorage.setItem(INSTANCE_KEY, instanceId);
  } catch {
    sessionPersistent = false;
  }
  const identity = await createClientIdentity({
    ...options,
    initial: { ...options.initial, instanceId },
    read: async () => {
      const text = options.localStorage.getItem(DEVICE_KEY);
      return text === null ? undefined : (JSON.parse(text) as unknown);
    },
    write: async (metadata) => options.localStorage.setItem(DEVICE_KEY, JSON.stringify(metadata)),
    exclusive: (operation) => options.exclusive(DEVICE_KEY, operation),
  });
  let observed = identity.current();
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const listener of listeners) listener();
  };
  const unsubscribe = identity.subscribe(() => {
    observed = identity.current();
    changed();
  });
  const stopStorage = options.onStorage(() => {
    try {
      const text = options.localStorage.getItem(DEVICE_KEY);
      const saved = text === null ? undefined : options.parse(JSON.parse(text));
      if (
        saved &&
        saved.deviceId === observed.deviceId &&
        (saved.nameUpdatedAt > observed.nameUpdatedAt ||
          (saved.nameUpdatedAt === observed.nameUpdatedAt && saved.deviceName !== observed.deviceName))
      ) {
        observed = { ...observed, deviceName: saved.deviceName, nameUpdatedAt: saved.nameUpdatedAt };
        changed();
      }
    } catch {
      sessionPersistent = false;
    }
  });
  return {
    current: () => ({ ...observed }),
    persistent: () => sessionPersistent && identity.persistent(),
    async updateName(name, timestamp) {
      // Merge storage notifications before assigning a local timestamp.
      await identity.updateName(name, timestamp ?? Math.max(options.now(), observed.nameUpdatedAt + 1));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      stopStorage();
      unsubscribe();
      listeners.clear();
    },
  };
}
