import type { Effect } from 'effect';
import type * as SecureStore from 'expo-secure-store';

import type { HostChoicePreferenceError } from '../../dataTypes/clientStorageErrors';

export type HostChoiceSecureStorage = Pick<
  typeof SecureStore,
  'getItemAsync' | 'setItemAsync' | 'deleteItemAsync' | 'WHEN_UNLOCKED_THIS_DEVICE_ONLY'
>;

export interface HostChoicePreferenceService {
  readonly select: (hostId?: string, scopeNamespace?: string) => Effect.Effect<void, HostChoicePreferenceError>;
  readonly restore: (
    scopeFor: (hostId: string) => string | undefined,
  ) => Effect.Effect<string | undefined, HostChoicePreferenceError>;
}
