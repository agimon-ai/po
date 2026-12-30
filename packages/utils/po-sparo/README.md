# @agimon-ai/po-sparo

FSL-1.1-MIT-licensed sparse Git worktrees and scoped pnpm installs. This utility has no Po runtime dependency, private registry configuration, Nx generators or repository-specific defaults.

Requires Node.js 24+ and Git with worktree and sparse-checkout support. Install pnpm if you
will run a scoped install (including `create` without `--no-install`).

The CLI and library share the consumer's Zod 4 instance. If your package manager does not install peers automatically, install `@agimon-ai/po-sparo` and `zod@^4.6.7` together.

## Policy

Pass an explicit, validated policy:

```json
{
  "profilePattern": "profiles/{profile}.json",
  "baseFolders": ["docs", ".po"],
  "excludeFolders": ["vendor"]
}
```

Profiles contain `{ "includeFolders": ["apps/example"] }`. Profile names are letters, numbers, underscores and hyphens, starting with a letter or number. Patterns and folders must be safe repository-relative POSIX paths. Repeated `{profile}` substitutions must name the same profile. `full` is reserved for a complete checkout.

Exclusions remove overlapping folders from profile/create cones; expand refuses them. Ancestors of exclusions are also disallowed because Git cone mode includes all descendants. Git always includes root-level files and files directly in ancestors of selected folders. Exclusions are not a security boundary.

Profiles are read from Git at the selected ref, not from the working tree. New branches use `base`; existing branches use their own commit. Reapply reads HEAD and retains expanded folders. State stays at `<git-dir>/sparo/state.json` (version 1), with a shared mkdir lock at `<git-common-dir>/sparo/lock`. There is no migration.

## Library

```ts
import { createGitEngineService, PO_GIT_ENGINE_SERVICE } from '@agimon-ai/po-sparo';

const engine = createGitEngineService({ fs, exec: ({ environment }) => runnerFor(environment), logger });
const operation = { environment: admittedEnvironment, signal };
const profiles = await engine.profiles(repoRoot, policy, operation);
await engine.create({ repoRoot, path, branch, base, profile, install: false }, policy, operation);
await engine.expand(path, ['apps/another'], policy, operation);
await engine.reapply(path, policy, operation);
await engine.install(path, policy, operation);
```

`PO_GIT_ENGINE_SERVICE` is `po/git-engine`. `GitEngineService` is the narrow typed contract for a host to bind. The utility does not bind service contracts itself. Bind capabilities per admitted execution context, never cache another session's environment.

`fs` implements `SparoFileSystem`. The service factory's `exec(operation)` binds an `ICommandRunner` to that request's admitted environment and must honor `options.signal`, including fresh cleanup signals. Arguments are arrays, not shell strings. The host supplies execution environment explicitly. Runtime core has no Node imports or ambient environment reads.

For Po's filesystem, use `createPoFsAdapter(poFs, signal => hostContextFor(signal))`. It handles PoFs `Result` values, context arguments and explicit non-recursive mkdir. The context factory must bind the supplied signal, including fresh cleanup signals. Exclusive directory creation must fail on collision with `EEXIST` (possibly in the error cause), not silently succeed. `not_found` and Node `ENOENT` are both supported for missing state.

`createSparoEngine({ fs, exec, logger, policy, signal })` binds a single operation or CLI invocation and also exposes `init`, `plan`, `status`, `list`, `remove` and `doctor`. `init` is an explicit prerequisite for sparse creation: it backs up shared Git config and enables per-worktree configuration. Other methods never enable it silently.

## CLI

```sh
sparo --policy policy.json init --repo /repo
sparo --policy policy.json profiles --repo /repo
sparo --policy policy.json create /worktrees/example feature -p example --repo /repo --no-install
sparo --policy policy.json expand apps/another --path /worktrees/example
sparo --policy policy.json reapply /worktrees/example
sparo --policy policy.json install /worktrees/example
```

Use `--policy-json '<json>'` instead of `--policy <file>` when passing a validated policy snapshot from a runner. Both accept the same policy; neither reads defaults from the checkout. Use `--help` with a policy and command for command-specific options.

Create installs by default unless `--no-install` is supplied. Sparse install prunes a pnpm v9 lockfile temporarily, runs `pnpm install --frozen-lockfile --prefer-offline`, and restores the original even after failure or cancellation. Full installs use the original lockfile.

Only CLI composition binds Node filesystem and subprocess APIs. The standalone CLI lets Node inherit its invoking shell's environment; it does not read `process.env`. Library callers provide their own exec capability.

This package excludes release checkout logic, product registries, profile generators and repository-specific configuration.

## Verify

Run `pnpm test` from this package. Expect the profile tests to sort and deduplicate folders
and drop entries already covered by a parent.
