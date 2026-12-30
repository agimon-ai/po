import { Layer } from 'effect';

import { HomeCacheStorageLive, HomeDatabaseOpener, NativeHomeDatabaseOpenerLive } from '../homeCacheStorage';
import { HostChoicePreferenceLive, HostChoiceSecureStorageTag } from '../hostChoicePreference';
import {
  NativeOutboxDatabaseOpenerLive,
  OfflineOutboxStorageLive,
  OutboxDatabaseOpener,
} from '../offlineOutboxStorage';
import type { ClientStorageDependencies } from './type';

export type { ClientStorageDependencies } from './type';

/** Composed Effect layer for native nonvisual client storage services. */
export const ClientStorageLive = Layer.mergeAll(
  HomeCacheStorageLive,
  OfflineOutboxStorageLive,
  HostChoicePreferenceLive,
);

/** Builds a fully satisfied client storage layer from injected platform or test capabilities. */
export const makeClientStorageLayer = (deps: ClientStorageDependencies) =>
  ClientStorageLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HomeDatabaseOpener, { open: deps.openHomeDatabase }),
        Layer.succeed(OutboxDatabaseOpener, { open: deps.openOutboxDatabase }),
        Layer.succeed(HostChoiceSecureStorageTag, deps.secureStorage),
      ),
    ),
  );

/** Default native database opener layer; callers provide HostChoiceSecureStorageTag at the app boundary. */
export const NativeClientStorageLive = ClientStorageLive.pipe(
  Layer.provide(Layer.mergeAll(NativeHomeDatabaseOpenerLive, NativeOutboxDatabaseOpenerLive)),
);
