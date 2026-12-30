# @agimon-ai/po-host-node

Node bindings for Po's host contracts. Entrypoints (the `po` CLI, tests, and local tools) compose these Effect layers; `packages/core/*` never imports this package. Swap any layer at the entrypoint to override a binding.

## Core layers and drivers

- `NodePlatformLive` / `createNodePlatformLayer`: provides `Sqlite`, `ExecutionEnvFactory`, and `HostRuntime` from `@agimon-ai/po-contract`.
- `createNodeSessionStorage` / `NodeSessionStorageLive`: lock-owned SQLite session files behind `SessionStorage` from `@agimon-ai/po-persist`.
- `openNodeSqliteStorage` / `openNodeSqliteDatabase`: the `node:sqlite` driver.
- Local filesystem, process, and isolation helpers: guarded files, local files, artifact and attachment files, private documents, private socket directories and spool files, directory watching, history ownership leases, `runExecutable`, `createNodeScriptRealm`, and `NodeWebSecurityCryptoLive`.

## Subpath exports

- `@agimon-ai/po-host-node/runtimeEnvironment` and `./runtimeIdentity`: validated runtime environment initialization and canonical module paths.
- `@agimon-ai/po-host-node/workspaceRegistry`: workspace registry and Git common directory resolution.
- `@agimon-ai/po-host-node/poPackage`, `./piSettings`, `./moduleResolution`, `./runtimePackages`, `./packageResource`: Po package manifests, Pi settings checks, checkout/package entry resolution, runtime package release-age policy, and package resource reading.
- `@agimon-ai/po-host-node/webCompositions`, `./bundlePublicationWorker`, `./bundleSigner`: web composition staging, Ed25519 bundle signing (`createBundleSigner`), and publication worker.
- `@agimon-ai/po-host-node/executionBudget` and `./restartPolicy`: server execution budgets and recycle-loop restart policies.
- `@agimon-ai/po-host-node/codexOAuth`: Node Codex OAuth file store and callback server.

## Architecture boundary

Packages under `packages/core/*` and portable foundations must never import `@agimon-ai/po-host-node`. Compose it only in Node entrypoints and Node-specific tests.

## Development

```bash
pnpm --filter @agimon-ai/po-host-node build
pnpm --filter @agimon-ai/po-host-node test
pnpm --filter @agimon-ai/po-host-node typecheck
pnpm --filter @agimon-ai/po-host-node lint
```

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
