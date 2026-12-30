export const DEVICE_AUTH_CHALLENGE_BODY_BYTES = 256;

export const DEVICE_AUTH_AUTHENTICATE_BODY_BYTES = 1024;

export const TRUSTED_DEVICE_REGISTER_BODY_BYTES = 2 * 1024;

/** Most trusted native devices the host keeps on disk. */
export const TRUSTED_DEVICE_LIMIT = 32;

/** A reconnect challenge has to survive a slow network and a cold app start. */
export const DEVICE_AUTH_CHALLENGE_TTL_MS = 120_000;

/** Matches the passkey step-up window: long enough for Face ID, short enough to be useless when captured. */
export const DEVICE_STEP_UP_CHALLENGE_TTL_MS = 60_000;

/** Upper bound on outstanding device challenges; the oldest is dropped first. */
export const DEVICE_CHALLENGE_LIMIT = 1024;

export const NATIVE_PUSH_BODY_BYTES = 8 * 1024;
