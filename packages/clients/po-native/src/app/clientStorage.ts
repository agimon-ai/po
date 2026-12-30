import type { HomeCacheStorage, OutboxStorageAdapter } from '@agimon-ai/po-web-dashboard/core';
import { Effect, Layer, ManagedRuntime } from 'effect';

import { NativeClientStorageLive } from '../services/clientStorage';
import { HomeCacheStorageTag } from '../services/homeCacheStorage';
import { HostChoicePreferenceTag, HostChoiceSecureStorageTag } from '../services/hostChoicePreference';
import { OfflineOutboxStorageTag } from '../services/offlineOutboxStorage';

const NativeHostChoiceSecureStorageLive = Layer.effect(
  HostChoiceSecureStorageTag,
  Effect.promise(() => import('expo-secure-store')),
);

const nativeClientStorageLayer = NativeClientStorageLive.pipe(Layer.provide(NativeHostChoiceSecureStorageLive));

const clientStorageRuntime = ManagedRuntime.make(nativeClientStorageLayer);

export const clientHomeCache: HomeCacheStorage = {
  read: (key) => clientStorageRuntime.runPromise(Effect.flatMap(HomeCacheStorageTag, (storage) => storage.read(key))),
  write: (key, entry) =>
    clientStorageRuntime.runPromise(Effect.flatMap(HomeCacheStorageTag, (storage) => storage.write(key, entry))),
  purgeHost: (hostId) =>
    clientStorageRuntime.runPromise(Effect.flatMap(HomeCacheStorageTag, (storage) => storage.purgeHost(hostId))),
  purgeAll: () => clientStorageRuntime.runPromise(Effect.flatMap(HomeCacheStorageTag, (storage) => storage.purgeAll())),
};

export const clientOfflineOutboxStorage: OutboxStorageAdapter & { purge(): Promise<void> } = {
  load: () => clientStorageRuntime.runPromise(Effect.flatMap(OfflineOutboxStorageTag, (storage) => storage.load())),
  save: (items) =>
    clientStorageRuntime.runPromise(Effect.flatMap(OfflineOutboxStorageTag, (storage) => storage.save([...items]))),
  purge: () => clientStorageRuntime.runPromise(Effect.flatMap(OfflineOutboxStorageTag, (storage) => storage.purge())),
};

export const clientHostChoicePreference = {
  select: (hostId?: string, scopeNamespace?: string) =>
    clientStorageRuntime.runPromise(
      Effect.flatMap(HostChoicePreferenceTag, (preference) => preference.select(hostId, scopeNamespace)),
    ),
  restore: (scopeFor: (hostId: string) => string | undefined) =>
    clientStorageRuntime.runPromise(
      Effect.flatMap(HostChoicePreferenceTag, (preference) => preference.restore(scopeFor)),
    ),
};
