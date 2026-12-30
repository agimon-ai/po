import type { ExpoClientStorage } from '@better-auth/expo/client';

import type { AccountKeyPort } from '../accountTrust';

/**
 * expo-secure-store as the phone passes it in. Better Auth Expo needs both its sync and async
 * readers, so the module itself is handed over rather than an async-only wrapper.
 */
export type PhoneSecureStore = ExpoClientStorage & {
  deleteItemAsync(key: string, options?: Parameters<ExpoClientStorage['getItemAsync']>[1]): Promise<void>;
  readonly WHEN_UNLOCKED_THIS_DEVICE_ONLY: NonNullable<
    NonNullable<Parameters<ExpoClientStorage['getItemAsync']>[1]>['keychainAccessible']
  >;
};

/** The parts of a paired computer that grant delivery reads. Pairing itself stays with the phone. */
export interface PhonePairedHost {
  readonly id: string;
  readonly federationHostId?: string;
  readonly person?: { readonly issuer: string; readonly subject: string };
}

export type PhoneHostRequest = (path: string, init?: RequestInit) => Promise<Response>;

/** A native Sign in with Apple result. `undefined` means Apple sign-in is unavailable on this device. */
export type PhoneAppleCredential =
  | { readonly identityToken?: string | null; readonly authorizationCode?: string | null }
  | undefined;

/** Capabilities the phone app binds once at its composition root. None of them make account decisions. */
export interface PhoneAccountHost {
  /** The device-bound key bridge. */
  readonly keys: AccountKeyPort;
  readonly secureStore: PhoneSecureStore;
  /** The platform fetch Better Auth sends through (Expo's on the phone). */
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Asks the OS for an Apple credential bound to `nonce`. */
  readonly appleCredential: (nonce: string) => Promise<PhoneAppleCredential>;
  /** Lets a browser sign-in return to the app (WebBrowser.maybeCompleteAuthSession). */
  readonly completeAuthSession: () => void;
  /** The identity home this build was configured with, unvalidated. */
  readonly configuredIssuer: () => unknown;
  /** Synchronously fences cached host data before an account change. */
  readonly purgeSnapshots: () => void;
  readonly pairedHosts: () => Promise<readonly PhonePairedHost[]>;
  readonly hostRequest: (hostId: string) => PhoneHostRequest;
}
