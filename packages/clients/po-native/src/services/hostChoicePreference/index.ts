import { Context, Effect, Layer, Ref, Semaphore } from 'effect';

import { HostChoicePreferenceError } from '../../dataTypes/clientStorageErrors';
import type { HostChoicePreferenceService, HostChoiceSecureStorage } from './type';

export type { HostChoicePreferenceService, HostChoiceSecureStorage } from './type';

const KEY = 'po.host-choice.v1';

/** DI contract for the SecureStore backing the host choice preference. */
export class HostChoiceSecureStorageTag extends Context.Service<HostChoiceSecureStorageTag, HostChoiceSecureStorage>()(
  'po-native/HostChoiceSecureStorage',
) {}

/** Native Effect service for ordered, disposable host choice persistence. */
export class HostChoicePreferenceTag extends Context.Service<HostChoicePreferenceTag, HostChoicePreferenceService>()(
  'po-native/HostChoicePreference',
) {}

/** Ordered writes ensure a slow selection cannot undo a later removal. Never use the Home snapshot cache. */
export const makeHostChoicePreference = (
  storage: HostChoiceSecureStorage,
): Effect.Effect<HostChoicePreferenceService> =>
  Effect.gen(function* () {
    const options = { keychainAccessible: storage.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
    const gate = yield* Semaphore.make(1);
    const generation = yield* Ref.make(0);

    const select: HostChoicePreferenceService['select'] = (hostId, scopeNamespace) =>
      Ref.update(generation, (value) => value + 1).pipe(
        Effect.andThen(
          gate.withPermits(1)(
            Effect.tryPromise({
              try: () =>
                hostId && scopeNamespace
                  ? storage.setItemAsync(KEY, JSON.stringify({ version: 1, scopeNamespace, hostId }), options)
                  : storage.deleteItemAsync(KEY, options),
              catch: (cause) => new HostChoicePreferenceError({ operation: 'select', cause }),
            }),
          ),
        ),
      );

    const restore: HostChoicePreferenceService['restore'] = (scopeFor) =>
      Effect.gen(function* () {
        const pending = yield* Ref.get(generation);
        yield* gate.withPermits(1)(Effect.void);
        const raw = yield* Effect.tryPromise({
          try: () => storage.getItemAsync(KEY, options),
          catch: (cause) => new HostChoicePreferenceError({ operation: 'restore', cause }),
        });
        const current = yield* Ref.get(generation);
        if (!raw || pending !== current) return undefined;
        try {
          const value = JSON.parse(raw);
          if (
            value?.version === 1 &&
            typeof value.hostId === 'string' &&
            typeof value.scopeNamespace === 'string' &&
            value.scopeNamespace === scopeFor(value.hostId)
          )
            return value.hostId;
        } catch {
          /* Corrupt preferences are disposable. */
        }
        yield* select();
        return undefined;
      });

    return { select, restore };
  });

export const HostChoicePreferenceLive = Layer.effect(
  HostChoicePreferenceTag,
  Effect.gen(function* () {
    const storage = yield* HostChoiceSecureStorageTag;
    return yield* makeHostChoicePreference(storage);
  }),
);

/** Ordered writes ensure a slow selection cannot undo a later removal. Never use the Home snapshot cache. */
export function hostChoicePreference(storage: HostChoiceSecureStorage) {
  const options = { keychainAccessible: storage.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  let writes = Promise.resolve();
  function select(hostId?: string, scopeNamespace?: string) {
    writes = writes
      .catch(() => undefined)
      .then(() =>
        hostId && scopeNamespace
          ? storage.setItemAsync(KEY, JSON.stringify({ version: 1, scopeNamespace, hostId }), options)
          : storage.deleteItemAsync(KEY, options),
      );
    return writes;
  }
  async function restore(scopeFor: (hostId: string) => string | undefined): Promise<string | undefined> {
    const pending = writes;
    await pending;
    const raw = await storage.getItemAsync(KEY, options);
    if (!raw || pending !== writes) return undefined;
    try {
      const value = JSON.parse(raw);
      if (
        value?.version === 1 &&
        typeof value.hostId === 'string' &&
        typeof value.scopeNamespace === 'string' &&
        value.scopeNamespace === scopeFor(value.hostId)
      )
        return value.hostId;
    } catch {
      /* Corrupt preferences are disposable. */
    }
    await select();
    return undefined;
  }
  return { select, restore };
}
