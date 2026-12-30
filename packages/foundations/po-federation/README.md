# @agimon-ai/po-federation

Federation grant, replay, feed and home-access stores shared by the Po remote gateway and Cloud.

## Requirements and composition

Requires Node.js 24 or newer. Po ships this package as a fixed foundation: the CLI and Cloud both compose it, so it is never selected in `.po/presets.yaml`.

## Entries

- `@agimon-ai/po-federation`: `createFederationGrantStore`, `createFederationReplayStore`, `createFederationFeedStore`, `createFederationHomeAccess`, `createHubFederationBoundary`, `createFederationAdmissions` and `federationPartialResults`, plus the `HubFederationPlatform`, `HubFederationTrust` and `HubTrustState` types the remote gateway implements.

An embedding host must supply `po/sqlite`; installing the library alone does not expose federation routes.
Every store takes a database from the host's `po/sqlite` service, so the same code runs on Node and in Cloud's Durable Objects. po-core never imports this package; the federation wire schemas live in `@agimon-ai/po-core`.

## Help

The package registers `help-how-to-federation` in Help mode through `src/prompts/help-how-to-federation/SKILL.md`.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
