# Remote security

A paired device can prompt an agent with shell, filesystem, provider, MCP, or computer-use access. Treat that authority as control of the session, not read-only dashboard access. Authentication, payload encryption, code verification, and execution containment are separate boundaries.

## Ownership and listeners

Po Web serves assets and proxies the local headless endpoint. The headless remote runtime owns pairing, device sessions, passkeys, sealed traffic, and a separate loopback gateway. Cloudflared uses an ephemeral gateway port. The [Tailscale Serve option](https://github.com/agimon-ai/po/blob/main/templates/po-selfhost-vps/README.md#optional-private-https-with-tailscale-serve) uses a fixed port and operator-managed TLS. The accepted socket selects local or tunnel policy; caller-supplied forwarded headers cannot establish locality or replace device pairing.

Keep the normal listeners on loopback. Host and Origin checks block common hostile-page and DNS-rebinding paths, but a same-user process can omit or forge headers. Development origin allowances are not authentication. Binding a presentation listener to `0.0.0.0` does not enable safe remote access.

The tunnel listener requires the configured public origin and restricts unauthenticated access to specific bootstrap and authentication routes. A successful readiness probe checks those probes, not every possible route or tunnel-provider behavior.

## Pairing and device authority

The host displays a pairing link whose fragment contains a claim code, channel public key, bundle signer, and minimum revision. Fragments are not sent in ordinary HTTP requests, but the initial page can read them. Do not share the link or place it in logs.

Claiming a code creates a pending request. A person at the host must approve it; approval can be redeemed once. The polling request ID is temporarily redeemable authority and may appear in proxy query logs. Pairing is only as trustworthy as the host and any fingerprint comparison the person performs.

The remote browser receives a separate `__Host-po_device` cookie with Secure, HttpOnly, root Path, no Domain, and SameSite=Lax. It is not the headless attach token. HttpOnly prevents reading the cookie, not same-origin requests made by compromised script. Browser expiry does not override shorter configured idle or absolute server expiry.

Live device sessions and pending pairing state belong to the running headless remote runtime. Revocation drops the device's channels and sockets; persisted reconnect/passkey trust is a separate concern. Restarting only an externally managed presentation proxy is not equivalent to revoking a device on its headless host.

## Passkeys and escalation

Stable named tunnels support passkeys and fresh step-up for selected actions: provider login/logout, session creation, settings writes, MCP discovery/authorization, and computer-use activation. The relying-party ID comes from configured origin, not request headers.

Quick-tunnel hostnames, IP addresses, and other unsuitable relying-party names cannot provide that stable scope. Quick tunnels skip passkey step-up; ordinary prompts and tool approvals also do not require a biometric gesture. A stolen valid device session can therefore still drive ordinary agent work. Prefer a named tunnel when step-up is required.

## Payload privacy and code delivery

Browser and headless host use purpose-specific P-256 ECDH channels, directional HKDF keys, and AES-GCM envelopes with monotonic counters. Remote browser HTTP must use `browserTransport.fetch` from `@agimon-ai/po-web-security/browser`, or `browserTransportForHost(hostId).fetch` for an explicitly targeted host; arbitrary plugin `fetch` calls can bypass sealing. Packages remain trusted executable inputs.

Sealing hides post-pairing payloads from a relay, not bootstrap assets, timing, sizes, or connection metadata. It cannot protect against a host or browser already executing hostile code.

The QR pins a signing key and minimum revision. Signed manifests bind asset paths, MIME types, lengths, and SHA-256 digests. The service worker stages and verifies required bytes before activating a revision; failed updates retain the last verified publication. Deferred PDF/Mermaid assets remain bound to the signed revision and are verified on first use. Missing or invalid deferral policy falls back to eager verification. Legacy offline caches cannot fetch missing bytes until current signed metadata is established.

Shell and plugin publications use revision-specific raw and verified paths, preventing mixed revisions. Session files and previews are not signed application assets or offline application-cache entries; remote previews use bounded sealed delivery, `no-store`, and temporary Blob URLs.

**The first executable bootstrap is not self-authenticating.** An edge that replaces `/pair` or the initial `/sw.js` can remove the verifier or steal fragment values. Confirm the signing-key fingerprint through a trusted channel when the origin is not already trusted.

## Proxied development sites

A locally registered `/devproxy/<name>/` target names a loopback port, not a caller-controlled upstream URL. Configure the application with that base path. Registration is local-only; using the registered target is available to paired devices.

This has two important limits:

- The development page shares the Po Home origin. Browser-only XSS or an untrusted script can reach same-origin state, including channel-key storage. Stripping the Po Home cookie from upstream requests does not remove that browser-side risk.
- Dev-site subresources and hot-reload sockets bypass sealing and signed-bundle caching. The tunnel provider can read or alter that traffic.

Do not proxy an application you would not trust beside Po Home.

## Session MCP

Session MCP uses separate bearer, signed-URL, or confidential OAuth credentials and explicit capability grants. These are not paired-browser cookies or the proxy's internal token. Host-only registration, exact OAuth callbacks, resource/session binding, revocation, and current grants remain mandatory.

Granting shell tools grants the session's operating-system authority. Revocation prevents later admissions but cannot undo completed side effects. Some registrations survive host restart while live OAuth tokens do not; use the [Session MCP guide](session-mcp.md) for exact setup and lifetime rules.

## Reachability, containment, and notifications

A directory picker limits discovery, not filesystem authority. Unsandboxed work runs with the server account's privileges. Optional workspace sandbox providers can run a workspace in a container when installed, available, and explicitly selected. Remote access does not automatically contain all of Po Home. The container engine, writable mounts, allowed network access, and credentials inside the boundary remain trusted. Inspect the actual workspace sandbox state before relying on it; see [Po security](https://github.com/agimon-ai/po/blob/main/docs/security.md#isolation).

Do not rely on browser notifications for guaranteed approval delivery. The PWA has a generic Push event handler, but the current headless runtime has no active Web Push subscription/VAPID sender path. Open-page notifications and separately configured native notifications do not establish closed-app browser delivery.

Before sharing access: keep local listeners private, secure the tunnel account, inspect paired devices and expiry, trust installed packages, verify the intended signer, and check the workspace's actual execution boundary.
