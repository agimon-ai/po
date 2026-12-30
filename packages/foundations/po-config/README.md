# @agimon-ai/po-config

Typed configuration loading, validation, and session selection state for Po. The distribution loads Config before selectable packages; do not add it to a layer.

Requires Node.js 24 or newer. Pi consumers use the peer version declared in `package.json`.

## Runtime settings

Po reads host settings from `~/.po/config.yaml` and repository settings from `<repoRoot>/.po/config.yaml`. The strict runtime reader also applies the selected person's cached issuer-global settings beneath the host file, for portable keys only. It uses the session starter's identity when supplied, otherwise the host owner's. A missing cache contributes nothing. See [Hierarchy](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#hierarchy).

Merge rules depend on the field: repository trust policy defaults to `ask`; editor choice and autonomous voice capture are host-only; planning, voice, and default selection merge where supported. Unknown keys and invalid values fail loading. The settings inspection reader `readPoConfigLayers` reports host and repository layers by default. Pass `includeGlobalLayer: true` to also read the cached global layer beneath the host file; the session-config settings view opts in and reports a value set only there as `origin: 'default'` with `fromGlobal: true`, which is never resettable.

Runner admission is configured in the host's `${PO_HOME:-~/.po}/config.yaml`, not in a repository or portable global settings. Changes take effect on server restart. `PO_RUNNER_MAX_HEAVY_JOBS` overrides `runner.maxHeavyJobs`, which defaults to `2`. Named `runner.commandCaps` use unique IDs (`heavy` is reserved) and literal executable basenames, not paths or patterns. These limits are shared by workspaces on the host and do not grant permission to run a command. Named caps require all participating host binaries sharing the budget database to support them.

```yaml
runner:
  maxHeavyJobs: 2
  commandCaps:
    - id: native-build
      limit: 1
      commands: [cargo, xcodebuild]
```

```yaml
projectTrust: ask
selection:
  preset: copilot
  domains: [default]
  profile: reviewer
```

Selection names defaults. Definitions belong in `presets.yaml`, `domains.yaml`, and `profiles.yaml`, whose owning packages provide Help guidance. The [configuration contract](./src/prompts/help-how-to-config/references/config-contract.md) gives authoring examples; the parser in `src/services/configPolicy` owns accepted fields and merge behavior.

## Workspace declarations

Declare workspaces in repository `.po/workspaces.yaml`:

```yaml
workspaces:
  - name: Product
    path: .
    alias: product
    instructions: Focus on this product.
    metadata:
      '@example/plugin': { projectId: product }
```

Paths currently must resolve to the repository root, including equivalent symlinks. Declarations can share that root while receiving distinct workspace IDs. Names and aliases must be unique within the file. Metadata is JSON, not a credential store or an authorization boundary; each consuming plugin validates its own fields.

An existing declaration file is authoritative, including `workspaces: []`. Invalid or blank files fail rather than falling back. Only an absent file permits the deprecated repository `config.yaml` list. Personal declarations are ignored; Po does not migrate files automatically. Instructions are copied on initial admission, not overwritten later.

Hosts read declarations at composition boundaries with `readWorkspaceDeclarations`. Plugins inject `po/workspace-registry` instead of rereading YAML. Resolve the current workspace ID; path lookup can be ambiguous when declarations share a root.

If loading fails, fix the named key or declaration file and retry. If you intend to disable all
workspace declarations, keep `workspaces: []` rather than leaving the declaration file blank.

## Consume the session snapshot

For active settings, inject `PO_CONFIG_CONTRACT` in the session root and call `service.getSnapshot().settings` at use time. For late or replaceable providers, resolve the service at use time or use `scope.follow` and clear the reference on withdrawal. Do not call `load()` or fall back to disk. If the service is absent, report unavailability or retain the feature's safe disabled behavior.

Saved settings are not the session snapshot. Use these read-only contracts from `@agimon-ai/po-config` for policy checks and edit previews:

- `PO_HOST_CONFIG_CONTRACT` (`po/host-config`): `read()` reads the host alone. `global()` returns the portable issuer layer separately, never as host policy.
- `PO_WORKSPACE_CONFIG_CONTRACT` (`po/workspace-config`): `read()` reads only the admitted workspace. `merged()` uses normal precedence. `merged({ scope: 'workspace', text })` or a host override previews an edit without writing.

For session editors, use the `PO_SAVED_CONFIG_CONTRACT` pair when the host supplies a session-specific locator. Its `host` and `workspace` views keep the starter's portable settings, admitted home and configuration root separate from the profile and checkout. Hosts with one isolated workspace can provide the enclosing contracts directly.

Each `read()` returns the path, original text (undefined if absent), and parsed settings from one read. Use that text for conflict checks. Keep approval and writes in the existing editor. Neither service accepts a caller-supplied file path.

Snapshots are deeply frozen. Do not retain one across provider or session replacement. Selection changes go through the shared coordinator, not direct edits to harness state. Runtime packages use injected configuration; host composition code can use the FileSystem-based `readPoConfig` with explicit environment and home directory. Node-only loaders are compatibility shims, not portable runtime APIs.

Focused exports include `/config`, `/piConfig`, `/configSchema`, and `/piContext`; inspect `package.json` for the current public surface.

## Remote session summary

The remote `show_session` tool returns a read-only summary and an MCP App for compatible hosts. It exposes session identity and selection, not credentials, instruction text, or absolute repository paths. Conversation-routed callers must preserve host-supplied conversation metadata on every call, including refresh. Otherwise use a dedicated-session connection; there is no shared-session fallback.

MCP UI assets are generated by the build. Do not edit them or reuse an old content-hashed resource URI. Source tests do not establish behavior inside a third-party MCP App host.

## Development

Run `pnpm build`, `pnpm typecheck`, `pnpm test`, and `pnpm lint` from this package. Help guidance is published through `llms.txt` and `src/prompts`.

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).

## Shared browser grants

In the host's personal `~/.po/profiles.yaml`, add this catalog alongside `profiles.entries` or `profiles.roots`:

```yaml
profiles:
  browserResources:
    search-console: { mode: extension, profiles: [alice, bob] }
```

Add `browserResources: [search-console]` inside each existing personal profile's `integration`. Repository profiles, including same-name overrides, cannot receive or issue grants. The default `integration.browser` stays private. Use `await browser.launch({ resource: "search-console" })` for shared Chrome for Testing. Never supply a path, proxy or raw `po-shared-` profile name. **The grant shares signed-in account access, not just one URL.** Use a dedicated account. To revoke, remove the profile from the grant and refresh affected sessions' profiles. Saved browser data remains.

## Profile routines

Catalog entries, profile.yaml sidecars and inline profiles accept optional [structured routines](https://github.com/agimon-ai/po/blob/main/packages/foundations/po-profile/src/prompts/help-how-to-profile/references/profiles-contract.md#structured-routines). Each has a stable ID, objective and nonempty evidence checks. Optional KPIs require unique IDs per routine, action text, an integer target (1 to 24), a daily window and an IANA timezone. These definitions store no progress and do not replace reporting objectives or playbooks.
