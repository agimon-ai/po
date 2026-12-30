# @agimon-ai/po-identity

The account client for Po. It signs people in and keeps their device trust on the phone, Desktop and
web, and manages their Team. It holds no auth server code: the issuer lives in
`@agimon-ai/po-auth-server`, and the wire shapes both sides share live in `@agimon-ai/po-core`.

[Issuer enrollment](https://github.com/agimon-ai/po/blob/main/packages/clients/po-native/docs/host-link-bridge.md#account-operations) associates an account device and hub with the identity home. [Device pairing](https://github.com/agimon-ai/po/blob/main/docs/security.md#remote-access) is separate: the host approves the device for access to that computer. Signing in or enrolling at the issuer does not grant host access; a signed-in phone needs a fresh, approved QR pairing to connect to a new host.

## Entries

- `./phone`: the phone's account (`createPhoneAccount`, `createHostedAccount`) and their sign-in flows.
- `./account`: account pages, device trust, the host roster and renewable consent grants.
- `./desktopAccount`: Desktop's "Sign in with Po" device authorization, run in the main process.
- `./team`: the Team client shared by web, Desktop and the phone. Each platform lends its own
  credentials and fetch; the renderer never sees a cookie.
- `./extensions/native`: the bundled phone plugin.

Better Auth's client API and its Expo client are pinned to 1.7.12, the same release as the server.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
