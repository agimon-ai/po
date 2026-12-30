import { poClientMetadataFrom, type PoClientMetadata } from '@agimon-ai/po-core/clientMetadata';
import type { BundleManifest, SignedBundleManifest } from '@agimon-ai/po-web-security/browser';
import { Effect } from 'effect';

export const PWA_DATABASE = 'po-pwa';
export const PWA_DATABASE_VERSION = 1;
export const PWA_STATE_STORE = 'state';
export const ACTIVE_BUNDLE_KEY = 'active-bundle';
const PLUGIN_COMPOSITION_KEY_PREFIX = 'plugin-composition:';

export interface ActiveBundleState {
  signerPublicKey: string;
  manifestDigest: string;
  revision: number;
  cacheName: string;
  /** Absent on v1 state written before lazy verified assets existed. */
  manifest?: BundleManifest;
  /** Reverified after worker restarts before metadata can authorize asset delivery. */
  signedManifest?: SignedBundleManifest;
  /** Absent means the legacy cache is usable offline, but cannot fetch misses. */
  optionalAssetPaths?: string[];
}

export interface VerifiedPluginCompositionState {
  compositionId: string;
  signerPublicKey: string;
  manifestDigest: string;
  revision: number;
  cacheName: string;
  verifiedAssetBaseUrl: string;
  /** Absent on older records, which must fetch a signed manifest before reuse. */
  signedManifest?: SignedBundleManifest;
  lastUsedAt: number;
}

async function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  const outcome = await Effect.runPromise(
    Effect.callback<{ ok: true; value: T } | { ok: false; error: Error }>((resume) => {
      const cleanup = () => {
        request.removeEventListener('success', onSuccess);
        request.removeEventListener('error', onError);
      };
      const onSuccess = () => {
        cleanup();
        resume(Effect.succeed({ ok: true, value: request.result }));
      };
      const onError = () => {
        cleanup();
        resume(Effect.succeed({ ok: false, error: request.error ?? new Error('The PWA database request failed.') }));
      };
      request.addEventListener('success', onSuccess, { once: true });
      request.addEventListener('error', onError, { once: true });
      return Effect.sync(cleanup);
    }),
  );
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

async function transactionDone(transaction: IDBTransaction): Promise<void> {
  const error = await Effect.runPromise(
    Effect.callback<Error | undefined>((resume) => {
      const cleanup = () => {
        transaction.removeEventListener('complete', onComplete);
        transaction.removeEventListener('abort', onAbort);
        transaction.removeEventListener('error', onError);
      };
      const onComplete = () => {
        cleanup();
        resume(Effect.undefined);
      };
      const onAbort = () => {
        cleanup();
        resume(Effect.succeed(transaction.error ?? new Error('The PWA transaction aborted.')));
      };
      const onError = () => {
        cleanup();
        resume(Effect.succeed(transaction.error ?? new Error('The PWA transaction failed.')));
      };
      transaction.addEventListener('complete', onComplete, { once: true });
      transaction.addEventListener('abort', onAbort, { once: true });
      transaction.addEventListener('error', onError, { once: true });
      return Effect.sync(cleanup);
    }),
  );
  if (error !== undefined) throw error;
}

export async function openPwaDatabase(): Promise<IDBDatabase> {
  const request = indexedDB.open(PWA_DATABASE, PWA_DATABASE_VERSION);
  request.addEventListener('upgradeneeded', () => {
    const database = request.result;
    if (!database.objectStoreNames.contains(PWA_STATE_STORE)) database.createObjectStore(PWA_STATE_STORE);
  });
  return await requestValue(request);
}

/** The worker only mirrors the shell's device. It never allocates a device or instance. */
export async function readClientDevice(): Promise<PoClientMetadata | undefined> {
  const database = await openPwaDatabase();
  try {
    const transaction = database.transaction(PWA_STATE_STORE, 'readonly');
    const value: unknown = await requestValue(transaction.objectStore(PWA_STATE_STORE).get('client-device'));
    await transactionDone(transaction);
    const result = poClientMetadataFrom({ preface: { poClient: value } });
    if (result.status !== 'ok') return undefined;
    const { instanceId: _instanceId, ...device } = result.metadata;
    return device;
  } finally {
    database.close();
  }
}

export async function commitClientDevice(metadata: PoClientMetadata): Promise<void> {
  const { instanceId: _instanceId, ...device } = metadata;
  const database = await openPwaDatabase();
  try {
    const transaction = database.transaction(PWA_STATE_STORE, 'readwrite', { durability: 'strict' });
    transaction.objectStore(PWA_STATE_STORE).put(device, 'client-device');
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function readActiveBundle(): Promise<ActiveBundleState | undefined> {
  const database = await openPwaDatabase();
  try {
    const transaction = database.transaction(PWA_STATE_STORE, 'readonly');
    const value = await requestValue(transaction.objectStore(PWA_STATE_STORE).get(ACTIVE_BUNDLE_KEY));
    await transactionDone(transaction);
    return value as ActiveBundleState | undefined;
  } finally {
    database.close();
  }
}

export async function commitActiveBundle(state: ActiveBundleState): Promise<void> {
  const database = await openPwaDatabase();
  try {
    const transaction = database.transaction(PWA_STATE_STORE, 'readwrite', { durability: 'strict' });
    transaction.objectStore(PWA_STATE_STORE).put(state, ACTIVE_BUNDLE_KEY);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function clearActiveBundle(): Promise<void> {
  const database = await openPwaDatabase();
  try {
    const transaction = database.transaction(PWA_STATE_STORE, 'readwrite', { durability: 'strict' });
    transaction.objectStore(PWA_STATE_STORE).delete(ACTIVE_BUNDLE_KEY);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

function pluginCompositionKey(compositionId: string): string {
  return `${PLUGIN_COMPOSITION_KEY_PREFIX}${compositionId}`;
}

export async function readVerifiedPluginComposition(
  compositionId: string,
): Promise<VerifiedPluginCompositionState | undefined> {
  const database = await openPwaDatabase();
  try {
    const transaction = database.transaction(PWA_STATE_STORE, 'readonly');
    const value = await requestValue(transaction.objectStore(PWA_STATE_STORE).get(pluginCompositionKey(compositionId)));
    await transactionDone(transaction);
    return value as VerifiedPluginCompositionState | undefined;
  } finally {
    database.close();
  }
}

export async function listVerifiedPluginCompositions(): Promise<VerifiedPluginCompositionState[]> {
  const database = await openPwaDatabase();
  try {
    const transaction = database.transaction(PWA_STATE_STORE, 'readonly');
    const store = transaction.objectStore(PWA_STATE_STORE);
    const keys = await requestValue(store.getAllKeys());
    const values = await Promise.all(
      keys
        .filter((key): key is string => typeof key === 'string' && key.startsWith(PLUGIN_COMPOSITION_KEY_PREFIX))
        .map(async (key) => (await requestValue(store.get(key))) as VerifiedPluginCompositionState),
    );
    await transactionDone(transaction);
    return values;
  } finally {
    database.close();
  }
}

export async function commitVerifiedPluginComposition(state: VerifiedPluginCompositionState): Promise<void> {
  const database = await openPwaDatabase();
  try {
    const transaction = database.transaction(PWA_STATE_STORE, 'readwrite', { durability: 'strict' });
    transaction.objectStore(PWA_STATE_STORE).put(state, pluginCompositionKey(state.compositionId));
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export async function clearVerifiedPluginComposition(compositionId: string): Promise<void> {
  const database = await openPwaDatabase();
  try {
    const transaction = database.transaction(PWA_STATE_STORE, 'readwrite', { durability: 'strict' });
    transaction.objectStore(PWA_STATE_STORE).delete(pluginCompositionKey(compositionId));
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}
