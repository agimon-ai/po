import {
  normalizeClientDeviceName,
  poClientMetadataFrom,
  type PoClientMetadata,
} from '@agimon-ai/po-core/clientMetadata';

export interface DesktopIdentityStorage {
  read(): Promise<unknown>;
  write(metadata: PoClientMetadata): Promise<void>;
  randomId(): string;
  hostname: string;
  now(): number;
}

export async function createDesktopClientIdentity(storage: DesktopIdentityStorage) {
  let metadata: PoClientMetadata = {
    version: 1,
    deviceId: storage.randomId(),
    clientKind: 'desktop',
    deviceName: normalizeClientDeviceName(storage.hostname) ?? 'Desktop',
    nameUpdatedAt: storage.now(),
  };
  let persistent = true;
  try {
    const result = poClientMetadataFrom({ preface: { poClient: await storage.read() } });
    if (result.status === 'ok' && result.metadata.clientKind === 'desktop') {
      const { instanceId: _instanceId, ...device } = result.metadata;
      metadata = device;
    } else await storage.write(metadata);
  } catch {
    persistent = false;
  }
  let tail = Promise.resolve();
  return {
    current: (): PoClientMetadata => ({ ...metadata }),
    persistent: () => persistent,
    updateName(name: unknown, timestamp?: number): Promise<void> {
      const operation = tail.then(async () => {
        const normalized = normalizeClientDeviceName(name);
        if (!normalized) throw new Error('Enter a device name from 1 to 64 characters.');
        const updatedAt = timestamp ?? Math.max(storage.now(), metadata.nameUpdatedAt + 1);
        if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) throw new Error('Invalid device name timestamp.');
        // Host wins ties, matching the registry, so an equal timestamp with another name adopts it.
        if (
          updatedAt < metadata.nameUpdatedAt ||
          (updatedAt === metadata.nameUpdatedAt && normalized === metadata.deviceName)
        )
          return;
        const next = { ...metadata, deviceName: normalized, nameUpdatedAt: updatedAt };
        if (persistent) {
          try {
            await storage.write(next);
          } catch {
            persistent = false;
          }
        }
        metadata = next;
      });
      tail = operation.catch(() => undefined);
      return operation;
    },
  };
}
