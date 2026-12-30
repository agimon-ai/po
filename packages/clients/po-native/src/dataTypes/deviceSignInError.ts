import { Data } from 'effect';

/**
 * Silent reconnect with the identity key. The fresh tunnel key is trusted only after the pinned signer
 * attests it over this phone's own nonce.
 */
export class DeviceSignInError extends Data.TaggedError('DeviceSignInError')<{
  readonly message: string;
}> {
  readonly code = 'device_sign_in' as const;
}
