# @agimon-ai/po-auth-server

Global identity and account issuer for Po on Node and Cloudflare Durable Objects. It wraps Better Auth (pinned to 1.7.12 with Expo, SSO, and passkey support) and manages user accounts, device enrollment, signed identity tokens, network host rosters, and portable member settings. Pairing-only local hosts do not load this package.

## Configuration

The host reads configuration once at startup from admitted server environment variables. Individual sessions cannot reconfigure the issuer; changing configuration requires restarting the host.

- `PO_IDENTITY_ISSUER`: Issuer origin URL. Required on Cloudflare Workers; defaults to `http://localhost:7533` on Node.
- `PO_IDENTITY_JWT_KEY_WRAP`: Key-wrapping secret (at least 32 characters) used to encrypt signing keys and OAuth tokens at rest. Required on Cloudflare Workers; Node generates and stores one in `identity-key-wrap` under the Po home directory if omitted. Keep that file, because replacing it makes stored keys unreadable.
- `PO_UNSENDBOX_ENDPOINT`, `PO_UNSENDBOX_ORGANIZATION_ID`, `PO_UNSENDBOX_API_KEY`, `PO_UNSENDBOX_FROM`: Optional mail delivery settings. All four must be set together if an endpoint is configured.
- Optional OAuth providers: `PO_APPLE_*`, `PO_GOOGLE_*`, `PO_MICROSOFT_*`, and `PO_GITHUB_*` client ID and secret pairs (`PO_APPLE_BUNDLE_ID` for native Apple sign-in).
- `PO_IDENTITY_WEB_RP_ID`: Enables web account passkeys for the configured issuer origin.

Node stores its database in `identity.sqlite` under `PO_HOME`. Cloudflare Workers bind `PO_IDENTITY` to one `PoIdentityObject` per configured issuer. Serve the issuer over HTTPS in production.

## Browser sign-in surfaces

- **Node with identity enabled:** Serves account sign-in, team selection, device verification, invitations, owner setup, and sign-out under `/api/auth/browser/`, and mounts `/pair` separately for pairing a signed-in browser with the local computer.
- **Standalone Cloudflare Worker:** Serves the same `/api/auth/browser/` pages (including `/api/auth/browser/device`) without Node's `/pair` flow.
- **Hosted Po Cloud:** Serves `/auth/sign-in` and `/api/owner/*` through `CloudWebGateway`, backed by the `PO_AUTH` binding.

## Issuer endpoints

All issuer endpoints live under `/api/auth/`. Better Auth's built-in session-only `/token` and account-deletion endpoints are disabled so device binding and deletion cleanup cannot be bypassed.

- **Account sign-in:** Email OTP, magic links, configured OAuth providers, OIDC/SAML SSO, and optional web passkeys.
- **`GET /api/auth/jwks`:** Public signing keys for verifying issuer tokens.
- **`POST /api/auth/personal-org`:** Lazily creates a user's personal organization (and optionally allocates their first cloud workspace).
- **Device enrollment and recovery:**
  - `POST /api/auth/devices/enroll`: Enrolls a user's first device with proof of its private key and returns a one-time 256-bit recovery code (stored only as a salted PBKDF2-SHA-256 hash). Subsequent devices require signed approval from an existing trusted device or an owned hub.
  - `GET /api/auth/devices`: Lists the signed-in user's enrolled devices, public keys, trust state, revocation epoch, and any pending recovery.
  - `POST /api/auth/devices/approval/request`, `GET /api/auth/devices/approval`, and `POST /api/auth/devices/approval`: Short-lived, single-use device approval flow between a new device and an already trusted device.
  - `POST /api/auth/devices/recovery/code`: Enrolls a replacement device using the saved recovery code.
- **Tokens and key lookup:**
  - `POST /api/auth/identity-token`: Issues a 10-minute signed identity token bound to the calling user, organization membership, enrolled device key, and network audience.
  - `POST /api/auth/delegated-token`: Issues a short-lived delegated host token (up to 1 hour, capped at grant expiry) from a calling host's signed proof and a trusted device's signed consent. Requires the composing host to verify the calling host's key against the current network roster.
  - `POST /api/auth/device-key`: Cookie-free device key lookup for claimed hubs, authenticated with a short-lived signed host request and single-use nonce. Returns a uniform 404 for unknown, out-of-scope, replayed, or revoked requests.
- **Hub claims:** `POST /api/auth/hubs/claim` registers a hub's public key using a signed claim from an enrolled device and a QR host attestation. Each hub still enforces its own local key pins independently.

## Network roster and member settings

The issuer also signs and serves network host rosters and portable member settings:

- `GET /api/auth/roster-metadata`: Publishes the issuer's roster signing public key (base64url DER P-256 SPKI) for hubs to pin at claim time.
- `POST /api/networks/own-hub-link`: Creates a user's personal organization if needed and returns its `networkId` without allocating a cloud workspace.
- `GET /api/networks/:networkId/roster`: Returns the current signed network roster snapshot to authenticated members or active member hosts.
- `POST /api/networks/:networkId/hosts` and `POST /api/networks/:networkId/changes`: Register host entries and owner-signed membership or eviction changes, advancing the network epoch transactionally. Hosts still verify records against their own locally pinned keys.
- `GET /api/account/settings?org=` and `PUT /api/account/settings`: Read and update portable member settings YAML (up to 16 KiB) with optimistic locking via `expectedHash` and `expectedMemberId`.

## Verification

Run the package checks from the repository root:

```sh
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-auth-server
```

The local composition test expects `/api/auth/jwks` to return `200` with a `keys` array and an unauthenticated `/api/workspaces` request to return `401`.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
