# Contributing to Po

Thanks for helping improve Po. It is still alpha, so keep changes focused and
show how you checked them. Small changes are easier to review and safer to release.

By participating, you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

Found a security problem? Keep it out of public issues. Follow
[SECURITY.md](SECURITY.md) to send a private vulnerability report.

## Requirements

Use Node.js 24 or newer, as required by the workspace `package.json`. To match
CI exactly, use Node.js 24.21.0 and pnpm 12.8.1. Those CI versions live in the
[workspace setup action](.github/actions/setup-monorepo/action.yml). A cold install needs
access to GitHub releases and `tar` to fetch and unpack Runner payloads.
Run commands in this guide from the repository root.

```bash
node --version
pnpm --version
pnpm install
```

### Runner native payloads

Runner ships prebuilt RMUX and RTK binaries, but the binaries are not checked into
this repository. During `pnpm install`, `scripts/fetch-runner-binaries.mjs` downloads
them from upstream GitHub releases, checks each file against its pinned SHA-256,
and installs it under the platform package's `vendor/` directory.

The first install downloads missing payloads. Later installs reuse the cache at
`.nx-cache/runner-binaries`.

```bash
pnpm runner:check    # verify what is installed against the pinned checksums
pnpm runner:fetch    # materialize anything missing
```

If a cached archive is corrupt, clear `.nx-cache/runner-binaries`, then rerun
`pnpm runner:fetch && pnpm runner:check`.

To move to a new upstream version, update the tag, asset name, and checksums in
`scripts/fetch-runner-binaries.mjs`. `pnpm audit:workspace` reads the same manifest, so the audit
follows automatically.

## Contribute database migrations

Follow [help-how-to-db-migrations](packages/modes/po-help/src/prompts/help-how-to-db-migrations/SKILL.md). Start with `scaffold-po-database`. Edit the [store models](packages/foundations/po-db/README.md) for each supported dialect, then build the owner package. Test on SQLite and, for dual-dialect packages, PGlite. Run `pnpm db:check`. Review the manifest, SQL, snapshots and lock together. Never edit shipped migrations.

## Choose the right package

Each package has one job. Put a change where that job belongs:

- The distribution host lives under `packages/cli/*`.
- Shared contracts and libraries live under `packages/core/*`.
- Fixed extension packages live under `packages/foundations/*`.
- Default distribution features live under `packages/default/*`.
- Optional modes live under `packages/modes/*`.
- Standalone client-facing processes live under `packages/clients/*`.
- Expo config plugins for native clients live under `packages/expo/*`.
- Shared utilities and prebuilt native payloads live under `packages/utils/*`.
- Selectable extensions live under `layers/<layer>/*`.
- Repository-owned development tools live under `packages/tooling/*`.
- Repository-owned domain plugins, skills, and helper agents live under `plugins/*`.
- Scaffolding templates and self-hosting starters live under `templates/*`.
- Cross-package integration, customization, and hook test suites live under `tests/*`.

Private applications and internal test suites (when present in an internal checkout) must never be published to npm or added to the alpha release group. Their packages use `private: true` and the `private-app` Nx tag; normal root package checks exclude that tag.

Keep Po-to-Po dependencies as `workspace:*`. Use published npm versions for
external foundation and MCP packages. The repository-owned
`@agimon-ai/vibe-lint-plugin-po-{extension,web,core,cli}` packages also use
`workspace:*`; their implementations live under `packages/tooling/`.

Preserve package exports, Pi entries, resources, runtime ordering, and the Runner
native payload manifest. Read [Architecture](docs/architecture.md) before changing
composition, extension lifecycles, session isolation, or public boundaries. When
public behavior or configuration changes, update the owning package's README too.

## Make and verify a change

Architecture rules live in `po-lint.config.yaml` and the [Vibe-Lint rule plugins](#vibe-lint-plugins).
`po init` seeds `@agimon-ai/po-lint` in `default.packages` in `~/.po/presets.yaml`.
To configure it, update that entry in place and keep the other default packages.
In a Po session, read the rules that apply before editing governed files:

```ts
lint.patterns({ files });
```

After the change, format the files you touched and run the deterministic architecture preflight:

```bash
pnpm exec oxfmt <paths>
```

```ts
lint.check({ files, mode: 'preflight' });
```

Run lint, type-check, build, and test for every affected Nx project. Replace the project name below
with the package you changed:

```bash
pnpm nx lint @agimon-ai/po-edit
pnpm nx typecheck @agimon-ai/po-edit
pnpm nx build @agimon-ai/po-edit
pnpm nx test @agimon-ai/po-edit
```

Run the additional checks that match the change:

- For example plugins, domains, marketplaces, or workflows, run `pnpm build` before
  `pnpm examples:check`. Success ends with `Example plugins, domains, marketplaces, and workflows passed validation.`
- `pnpm audit:workspace` for dependencies, package metadata, or workspace structure.
- `pnpm test:system` for release-affecting changes that need packed-install and runtime coverage.

### App preflight

With the checkout CLI built, run `pnpm preflight:app` to sync the dev environment and
parse its web, native and MCP JavaScript bundles. The command checks the local plugin
roots, CLI, web host and their workspace dependencies together with `effect-tsgo tsrs`
and typed Oxlint. App preflight enables every installed Effect diagnostic as an error
in both TSRS and Effect-patched Oxlint, including rules outside the strict preset.
Both checks temporarily defer five migrations: `strictBooleanExpressions`, `preferEffectArray`,
`asyncFunction`, `preferEffectString`, and `missingPipeableSignature`.
Type checks use original modules because bundling erases types.
A partial sync still fails the command even when the remaining checks pass.

Search `.nx-cache/preflight-app/app.txt` for `// Source: <path>` to inspect the combined
source. Edit the original file named in the diagnostic, not this generated view.
The adjacent `tsconfig.json` records the selected files and source aliases.

### Vibe-Lint plugins

Choose the rule plugin for your package: [CLI](packages/tooling/vibe-lint-plugin-po-cli/README.md),
[core](packages/tooling/vibe-lint-plugin-po-core/README.md),
[extension](packages/tooling/vibe-lint-plugin-po-extension/README.md), or
[web](packages/tooling/vibe-lint-plugin-po-web/README.md).

In Po, configure these plugins in `po-lint.config.yaml` and run the in-process `lint` checks above.

### Release checks

Authorized maintainers run the two-step manual release workflows on `main` or `release/*`:
[Release Prepare](.github/workflows/release-prepare.yml) checks Runner payloads, builds,
verifies migrations and database upgrades, typechecks, lints, prepares an immutable candidate
bundle, and runs packed-install system tests. [Release Publish](.github/workflows/release-publish.yml)
then verifies that candidate bundle and publishes it to npm through the `npm-release` environment.
Package unit tests and browser tests remain outside the release workflows.

The packed-install gate uses the clean test runner and runs the CLI and Sandbox
`test-system` targets serially. The consumer-install profile composition suite is
not included. Run `pnpm test:system` locally when your change affects packaging or
startup. A skipped Sandbox real-boot suite is not a pass. It requires `PO_SANDBOX_REAL_BOOT=1`,
`PO_SANDBOX_CLI_VERSION` set to an exact published CLI release, and a working Docker engine.

For native host changes, follow the [Native Host API SemVer policy](docs/architecture.md#native-host-api-semver-policy).
If a publish run fails partway through, inspect the npm registry and rerun
[Release Publish](.github/workflows/release-publish.yml) with the same prepared candidate tuple;
the workflow publishes only versions missing from the registry and reconciles the `alpha` and
`latest` dist-tags.

## Commits and pull requests

Use Conventional Commits, with an Nx project name as the scope or `root` and
`release` for repository-wide work. For example:

```text
feat(po-edit): reject stale hashline ranges
docs(root): clarify contribution checks
```

Keep each pull request focused. Explain what changes for the user, call out any
configuration or public contract changes, and list the checks you actually ran.
Leave generated changelogs to the release tooling.

## License

By submitting a contribution you confirm you have the right to do so, and you grant Agimon Pty Ltd a perpetual, irrevocable, worldwide, royalty-free license to use, modify, sublicense and relicense your contribution under any terms, including the MIT License, the Functional Source License and commercial licenses.
