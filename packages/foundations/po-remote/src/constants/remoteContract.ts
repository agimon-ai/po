// Pairing, tunnel and bundle-trust wire vocabulary that @agimon-ai/po-remote owns.

/** Dev proxy control plane: list targets anywhere, register or remove them only on the host. */
export const DEV_PROXY_TARGETS_ROUTE = '/api/remote/dev-proxy/targets';

export const PROTOCOL_SOCKET_ROUTE = '/api/ws';

/** The pairing page a scanned QR opens. Unauthenticated on the tunnel listener. */
export const PAIRING_PAGE_ROUTE = '/pair';

/**
 * The phone app's form of the same QR: its `po` scheme wrapping the encoded HTTPS pairing URL, so a
 * phone camera opens Po instead of the browser. The app unwraps it and checks the inner URL as usual.
 */
export const NATIVE_PAIRING_LINK_PREFIX = 'po://pair?link=';

/**
 * The origin a Tailcat connection signs and sends. The real `tc...` address is a secret and never an origin, so
 * host and app agree on this reserved placeholder instead; device keys still authenticate every request.
 */
export const TAILCAT_ORIGIN = 'https://tailcat.invalid';

/** Where the pairing page posts the scanned code. Unauthenticated on the tunnel listener. */
export const PAIRING_CLAIM_ROUTE = '/api/remote/pair';

/** Binds an issuer's one-use account proof to an existing pending pairing, without approving it. */
export const PAIRING_ACCOUNT_ROUTE = '/api/remote/pair/account';

/** Polled until the host approves or denies. Unauthenticated on the tunnel listener. */
export const PAIRING_STATUS_ROUTE = '/api/remote/pair/status';

/** Query parameter naming the pairing request; a path parameter would force a wildcard into the allowlist. */
export const PAIRING_STATUS_QUERY = 'request';

/** URL-fragment fields authenticated by seeing the host's physical QR. */
export const BUNDLE_SIGNING_KEY_PARAM = 's';

export const BUNDLE_MINIMUM_REVISION_PARAM = 'r';

/** The vite dev server port; the origin allowlist and vite.config.ts share this. */
export const WEB_DEV_SERVER_PORT = 7534;

/** How long a scanned pairing code stays claimable. */
export const PAIRING_CODE_TTL_MS = 120_000;

/** How long the host has to approve or deny a claimed request. */
export const PAIRING_REQUEST_TTL_MS = 180_000;

/** Cookie lifetime when session expiry is switched off; a session cookie can outlive the laptop. */
export const COOKIE_CEILING_SECONDS = 2_592_000;

/** Hub frame announcing remote-access state; sent to local and remote pages. */
export const REMOTE_STATE_TYPE = 'remote_state';

/** Hub frame announcing a device waiting for approval; sent to local pages only. */
export const REMOTE_PAIRING_REQUEST_TYPE = 'remote_pairing_request';

/**
 * Wire vocabulary for remote access, shared by the hub routes and the cockpit.
 *
 * Remote access binds a second loopback listener that a tunnel points at, and
 * everything arriving there must prove it holds a paired session. The
 * discriminator is the listening socket, not a header: a tunnel connects from
 * 127.0.0.1 like every local client, and there is no header a remote caller
 * cannot forge.
 */

/** REST surface for the remote-access control plane; local callers only, except turn-off and revoke. */
export const REMOTE_API_ROUTE = '/api/remote';

/**
 * The path every proxied dev-server request lives under. Both slashes matter: the leading one
 * anchors it at the root, and the trailing one keeps `/devproxyevil` from matching.
 */
export const DEV_PROXY_PREFIX = '/devproxy/';

/** Direct endpoint that establishes one scoped end-to-end channel. */
export const REMOTE_CHANNEL_ROUTE = `${REMOTE_API_ROUTE}/channel`;

/** The only authenticated HTTP gateway exposed on the tunnel listener. */
export const REMOTE_HTTP_ROUTE = `${REMOTE_API_ROUTE}/request`;

/** Device-bound, sealed routes for ephemeral live Web Push registration. */
export const REMOTE_PUSH_ROUTE = `${REMOTE_API_ROUTE}/push`;

export const REMOTE_PUSH_KEY_ROUTE = `${REMOTE_PUSH_ROUTE}/key`;

/** Messages the pairing page posts to the package-owned PWA service worker. */
export const BUNDLE_ACTIVATE_MESSAGE = 'po:activate-bundle';

export const BUNDLE_RESET_TRUST_MESSAGE = 'po:reset-bundle-trust';

export const BUNDLE_REFRESH_MESSAGE = 'po:refresh-bundle';

/**
 * Session cookie base name. Rendered `__Host-po_device` by hono's `host`
 * prefix, which refuses the cookie unless it is Secure, Path=/, and
 * Domain-less, so a sibling subdomain can neither read nor overwrite it.
 */
export const DEVICE_COOKIE = 'po_device';

/**
 * Passkey ceremonies exposed directly on the pairing surface.
 *
 * Sign-in is unauthenticated because it creates a session. Registration requires
 * the paired device cookie issued after host approval, but remains direct so the
 * self-contained pairing page can offer enrolment before loading the cockpit.
 */
export const PASSKEY_AUTH_BEGIN_ROUTE = '/api/remote/passkeys/authenticate/begin';

export const PASSKEY_AUTH_FINISH_ROUTE = '/api/remote/passkeys/authenticate/finish';

export const PASSKEY_REGISTER_BEGIN_ROUTE = '/api/remote/passkeys/register/begin';

export const PASSKEY_REGISTER_FINISH_ROUTE = '/api/remote/passkeys/register/finish';

/** Header carrying a step-up assertion for an action that needs more than a live session. */
export const STEP_UP_HEADER = 'x-po-assertion';

/**
 * Native device trust. A phone paired by QR registers an identity key and a biometric step-up key over
 * the sealed gateway, then reconnects with the identity key and no host approval.
 */
export const DEVICE_AUTH_CHALLENGE_ROUTE = `${REMOTE_API_ROUTE}/device-auth/challenge`;

export const DEVICE_AUTH_AUTHENTICATE_ROUTE = `${REMOTE_API_ROUTE}/device-auth/authenticate`;

/** Sealed only: registration bodies never travel where the relay can read them. */
export const TRUSTED_DEVICES_ROUTE = `${REMOTE_API_ROUTE}/trusted-devices`;

/** Signed by the host bundle signer: `origin`, `hostPublicKey`, `deviceNonce`. */
export const HOST_CHANNEL_KEY_TAG = 'po/host-channel-key/v1';

/**
 * Signed by the identity key and separately by the step-up key: `origin`, `hostPublicKey`,
 * `sessionDeviceId`, `identityPublicKey`, `stepUpPublicKey`, `platform`.
 */
export const DEVICE_REGISTER_TAG = 'po/device-register/v1';

/**
 * Signed by the identity key: `origin`, `challenge`, `hostPublicKey`, `trustedDeviceId`, `sessionKey`,
 * `protocolKey`, `httpKey`.
 */
export const DEVICE_AUTH_TAG = 'po/device-auth/v1';

/** Signed by the biometric step-up key: `origin`, `action`, `sessionDeviceId`, `challengeId`, `challenge`. */
export const DEVICE_STEP_UP_TAG = 'po/device-step-up/v1';

/** Sealed, trusted-native self registration only. */
export const NATIVE_PUSH_ROUTE = `${REMOTE_API_ROUTE}/native-push`;

/** Sealed per-activity routing, independent of ordinary notification registration. */
export const LIVE_ACTIVITY_ROUTE = `${REMOTE_API_ROUTE}/live-activity`;

export const LIVE_ACTIVITY_MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;

export const COMMITMENT_CAPABILITY_PARAM = 'cc';
export const PAIRING_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const PAIRING_COMMITMENT_VECTOR = {
  identityPublicKey: 'identity',
  hostPublicKey: 'host',
  requestId: 'request',
  clientCommitment: '-xya6rDTJhTLBFsk6SlM0LZa0rz_WnJjDQlrQgb_eBs',
  comparisonCode: '5NEG',
} as const;
