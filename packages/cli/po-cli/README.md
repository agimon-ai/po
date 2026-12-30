# Po

Po is a configurable agent runtime built on [Pi](https://github.com/earendil-works/pi). This package owns the `po` launcher and the client-neutral `po-server`. Selected packages supply tools, guidance, workflows, and interfaces; they are not all loaded into every session.

Po is alpha software. Configuration and package boundaries may change between releases. Node.js 24 or newer is required.

## Install and start

Follow [Install and launch](https://github.com/agimon-ai/po/blob/main/README.md#install-and-launch) for the browser setup. Install [`@agimon-ai/po`](https://www.npmjs.com/package/@agimon-ai/po) to get this package together with Po Web. Bare `po` sets up a new home, runs the first sync, then starts Po Web, which supervises a headless child; it prints installation guidance if Po Web is missing.

Use `po --help` to discover commands and `po sync --help` for the installed sync options. To check an installation before changing it:

```bash
po version --json
po doctor
po sync --check
```

### Providers

Manage sign-ins, the default model and thinking effort, and pinned models in **Settings > Providers**. Defaults and pins are stored per host in `~/.po/config.yaml`. `po install-pi` adds provider packages, not sign-ins or model selections. Po reads `~/.pi/agent` only for a one-time import on first start, so `pi install` does not reach Po. Install a Pi provider package with:

```bash
po install-pi 'npm:<package>'   # or git:<host>/<repo>, or a local path
```

npm and git packages install under `~/.po/agent`. Local paths are saved as absolute paths and load in place. Each source is added once to `providers.packages`; restart Po to load it. Both explicit and background sync install missing configured provider packages. A session skips any still-missing provider with a notice.

For direct server clients, use [`po-server`](docs/server/index.md) with a private token file. The executable is part of this package, not an extension to add to `presets.yaml`.

## Choose what a session loads

Personal defaults live under `~/.po`; repository overrides live under `<repository>/.po`:

- `config.yaml`: runtime and package settings.
- `presets.yaml`: default packages, named layers, and presets.
- `domains.yaml`: plugin catalogs and subject-specific skills, agents, hooks, and MCP access.
- `profiles.yaml`: optional persona files and environment defaults.

A preset selects the base package layers. Domains select content and integrations. A profile supplies a point of view. Modes expose temporary capabilities where their owning packages provide them. These choices are replaceable; they are not security isolation.

Repository entries replace same-named personal definitions. Relative paths resolve from the declaring root. Keep package-specific settings under their owning package, and pin remote Git/npm plugin sources when reproducibility matters.

Inspect a selection before starting a model:

```bash
po --preset copilot --no-domains --no-mcp --explain
po sync --check
po doctor
```

`--explain` can inspect MCP servers and execute their configured startup commands. Keep `--no-mcp` when that inspection is unwanted; it does not disable background sync. `sync --check` is read-only and reports missing packages or shared builds; it does not prove runtime behavior or API compatibility. `po doctor` checks config, presets, domains, profiles, inherited preset and mode settings, and package and web build readiness. It reports unsupported config keys and exits non-zero when a check fails. The checks do not repair problems, but first CLI startup can write the one-time Pi import marker.

See [Getting started](https://github.com/agimon-ai/po/blob/main/README.md#install-and-launch) and [Architecture](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#configuration) for configuration and extension ownership. Activate Help in a session for installed package guidance.

## Builds, updates, and recovery

Synchronization owns package installation and shared build production. The server can request background synchronization, but scope admission itself reads prepared packages and artifacts. With automatic sync disabled or unsuccessful, inspect notices and run `po sync` rather than assuming a missing feature loaded.

For a sealed image, run `po sync --prepare-server` at the final installation paths with the target Node runtime. This also works on an otherwise unchanged sync. It writes `build/server-packages.json` under the Po home and reports `serverPackagesSha256` with `--json`. Pin that digest in the trusted launcher as `PO_SERVER_PACKAGES_SHA256` alongside `PO_IMMUTABLE_INSTALL=1`. Never derive the pin from writable state at startup. Seal the entire installation and its dependency tree together with the launcher. Rebuild and repin for every change, including external dependency resolution. Do not use with writable packages or mutable parent dependencies.

Only a matching synced selection can reuse the host inventory. The server checks the pin, runtime, sync generation, selection, publication stamps, selected manifests and graph module bytes. It relies on image immutability for other dependency inputs. Missing or mismatched data falls back to live discovery. Trust, migrations and approvals remain live.
Built server entries are imported through content-addressed URLs. New sessions can use a new build; running sessions retain their loaded code unless an explicit supported reload replaces it. Host/workspace refresh and session selection changes have separate lifetimes. Browser reconnect is not a server reload.

Headless history uses SQLite session storage (`pi-durable`). Earlier legacy headless session files cannot be resumed or converted by this runtime and are left untouched. Back up important state before an upgrade. Deleting a session is not a promise to delete files it wrote into a workspace.

Runner chooses matching native artifacts; do not install RMUX or RTK payload packages directly. Non-interactive commands can use a supervised subprocess when no pane backend works; interactive commands require a supported pane backend. Inspect runner status and complete logs before retrying a command that may already have changed state.

## Trust and costs

Configured packages, hooks, MCP commands, plugins, and shell commands are executable inputs. They run with the session's admitted environment and execution privileges. Plan mode removes selected editing tools; it does not sandbox Bash or external systems. Workspace containment is an optional, explicitly selected capability, not an effect of remote pairing.

Transcript/model requests follow the configured providers. Voice can use local engines, but that does not make all session data local. Planning, delegation, workflows, compaction, and other enabled capabilities may make additional model calls. Commands and telemetry can contain sensitive caller-supplied values.

Calendar occurrences missed during downtime or busy execution are skipped, not replayed. A workflow launch acknowledgement is not workflow completion. Browser notifications are best-effort alerts, not guaranteed approval delivery. Read [Security](https://github.com/agimon-ai/po/blob/main/docs/security.md) before granting remote or unattended access.

## Contributor entry points

- [Server guides](docs/server/index.md): authenticated clients, protocol, package APIs, and lifecycle.
- [API export](docs/server/api-export.md): compiled OpenAPI/AsyncAPI contracts and strict coverage checks.
- [Contributing](https://github.com/agimon-ai/po/blob/main/CONTRIBUTING.md): repository development and verification.
- [Agent Experience](https://github.com/agimon-ai/po/blob/main/docs/agent-experience.md): why we design the agent environment and human collaboration together.

Shared contract packages (`po-core` and `po-hashline`) must be available before consumers such as Help and the distribution runtime. Release tooling owns changelogs and publication order; architecture checks and packed-install system tests gate release changes.

## License

[Functional Source License 1.1, MIT Future License (FSL-1.1-MIT)](https://agimon.ai/po/license): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).

The executable server is exported as @agimon-ai/po-cli/bin/serve. Desktop packagers can also resolve @agimon-ai/po-cli/extensionAssembler and use createComputerUseBinding from @agimon-ai/po-cli/server.
