# @agimon-ai/po-web-security

Shared security primitives for Po Home: the sealed-channel envelope, its `node:crypto`
and WebCrypto halves, and the signed bundle manifest.

This package starts no runtime. The Node host, browser, and bundled plugins use the same serialization and cryptographic contracts; the composition supplies trust, authorization, and persistence policy.

## Why it is a package

A plugin in another package cannot import from a client application, and the browser transport bindings must share one module instance so each sealed channel keeps one set of nonce counters. A second copy would start counting at
zero and can produce replay failures or unsafe nonce reuse. Keep one shared runtime instance; a package boundary alone does not enforce deduplication.

## Selected subpaths

| Import                                   | Runs where | What it carries                                                                                          |
| ---------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------- |
| `@agimon-ai/po-web-security`             | both       | The envelope contract, the bundle manifest shape, the canonical serialization both sides sign and verify |
| `@agimon-ai/po-web-security/browser`     | the page   | The WebCrypto channel and the shared `browserTransport` and `browserTransportForHost` APIs               |
| `@agimon-ai/po-web-security/node`        | the host   | The `node:crypto` channel, the host handshake, and the bundle signer                                     |
| `@agimon-ai/po-web-security/deviceProof` | the host   | Device proofs, federation verification, and issuer HTTP adapters                                         |

## The sealed channel

A hosted tunnel terminates TLS at its provider's edge, so without application sealing everything Po Home carries is plaintext to them. Sealing the payload underneath their TLS leaves them a relay that
sees timing and sizes but not content.

The QR pairing path anchors key exchange out of band. The host's ephemeral P-256 public key is printed on
the screen the user is holding, so the relay cannot substitute its own. A returning device instead receives
the current public key after proving a passkey. That path depends on the trusted code-delivery edge described
in [The signed bundle-manifest primitive](#the-signed-bundle-manifest-primitive), and the key itself is public rather than secret.

Three properties worth knowing, because getting any of them wrong is silent:

- **Separate keys per direction.** Derived with different HKDF info strings, so a message the server
  sent can never be replayed back at it as though the client had sent it.
- **Nonces are a random per-channel prefix plus a monotonic counter**, never random per message. A
  repeated nonce under one AES-GCM key leaks the XOR of two plaintexts and the authentication subkey;
  96 bits is small enough that random nonces collide at a rate worth caring about.
- **Both directions are serialized.** Sealing advances the counter and opening demands it strictly
  increase, so overlapping asynchronous calls are a correctness bug, not a race worth tolerating.
  `createSerialQueue` is what prevents a burst of socket sends from reordering into a self-inflicted
  replay.

Every failure names itself. A decryption failure otherwise shows up as a blank page with nothing to
go on.

## The signed bundle-manifest primitive

The Node signer traverses a public asset root without following symlinks, hashes each byte sequence, and signs
a strict canonical manifest v2 with ECDSA P-256. Every manifest is checked against a profile. The `web` profile
requires `/index.html`. The `native` profile requires one or more top-level `.js` modules (such as `/<hash>.js`), each
`text/javascript` and at most 4 MiB, so a manifest can never pass both profiles. Signer and verifier take the same profile. Revision state and the private key
are persisted atomically at mode `0600`; malformed or replaced state fails closed instead of rotating
silently.

The browser verifier accepts only the public SPKI and minimum revision pinned by the physical QR. Po's
package-owned service worker verifies the envelope and every asset before committing a Cache Storage revision,
then atomically records the active bundle in IndexedDB. A same-revision digest conflict, signer mismatch,
missing cache, bad MIME metadata, length mismatch, or hash mismatch is refused. The last-known-good bundle
remains active during a failed refresh.

This does not make the package-owned bootstrap self-protecting. A TLS edge that replaces `/pair` or `/sw.js`
could remove the verifier before it runs. Once the intended bootstrap is installed, however, host and plugin
JavaScript cannot execute until its signed bytes pass verification.

The same key also signs tagged attestations. `attestationBytes(tag, fields)` is
`UTF-8(tag + "\n" + JSON.stringify(fields))`, where the tag matches `po/<name>/v<n>` and `fields` is an ordered
list of strings. A canonical manifest starts with `2\n` and every tag starts with `p`, so neither signature can
stand in for the other. `verifyAttestation` (WebCrypto) and `verifyDeviceSignature` (`node:crypto`, P-256 keys only)
check them.

`canonicalManifest` is hand-rolled rather than `JSON.stringify` of the whole object, because a signature
is only worth anything if signer and verifier agree byte for byte, and key order in a JSON object is an
implementation detail.

## Public API

```ts
import { canonicalManifest, describeSealedFailure, isSealedEnvelope } from '@agimon-ai/po-web-security';
import { browserTransport, browserTransportForHost } from '@agimon-ai/po-web-security/browser';
import { createBundleSigner, createHostHandshake } from '@agimon-ai/po-web-security/node';
```

Use `browserTransport.fetch` for browser requests, or `browserTransportForHost(hostId).fetch` when explicitly targeting a host.

## Federation destination verification

`@agimon-ai/po-web-security/deviceProof` exports `createFederationVerifier`, `FederationReplayStore`, and
`createFederationIssuerHttp`. The verifier checks ES256 issuer JWTs, signed device and host
request proofs, delegated consent grants, exact recovery epochs, request scope/body binding, and
atomic single-use nonce admission. Identity tokens bind the device key thumbprint; delegated tokens bind the
calling host key thumbprint. Token org/role authority lasts only until its conservative
expiry. It does not create membership or authorize a workspace by itself.

Issuer origins and initial JWKS must be locally pinned at claim/join. Unknown `kid`
rotation and device-key/feed HTTP requests use only that origin with redirects refused.
Issuer JWKS keys are P-256 JWKs. Device thumbprints are derived from P-256 public keys encoded as base64url SPKI DER. Device keys come from a trusted local registry or the host-authenticated issuer lookup, not envelopes. The persisted issuer feed only removes authority: revocation tombstones revoke a device or advance the required epoch, never establish a trusted key. If the issuer is unavailable, the adapter rejects missing, future-dated, or more-than-ten-minute-old feed state.
The destination supplies its home-host ACL/provider-consent authorization callback.

[Issuer enrollment](https://github.com/agimon-ai/po/blob/main/packages/clients/po-native/docs/host-link-bridge.md#account-operations) pins account and hub identity at the identity home. [Device pairing](https://github.com/agimon-ai/po/blob/main/docs/security.md#remote-access) separately grants an approved device access to a specific host.

All replay times and envelope dates are milliseconds; JWT NumericDate claims are seconds.
Browser/native signers use `federationEnvelopeFields` from `browser` with
`attestationBytes(tag, fields)`. `browser` also exports `FEDERATION_FRESHNESS`.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

The round-trip test is the one that matters: it seals with `node:crypto` and opens with real
WebCrypto, so the two implementations cannot drift apart without a failure.

Maintained by [Agimon](https://agimon.ai/about).
