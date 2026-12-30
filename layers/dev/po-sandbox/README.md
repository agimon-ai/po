# @agimon-ai/po-sandbox

Sandbox layer for Po: registers the `container` sandbox provider on the host, runs one container per
sandboxed workspace, reports whether a session runs inside a container, and routes brokered providers when a
launch grants a credential broker.

Part of the [Po distribution](https://www.npmjs.com/package/@agimon-ai/po).

## Status

A new session of a sandboxed workspace runs in that workspace's container. Switching a workspace on moves its
saved sessions into the container; sessions already running on the host stay there until they close. Model calls
from a container go through the host's model gateway. The [setup guide](src/prompts/help-how-to-sandbox/SKILL.md)
has the prerequisites and a troubleshooting table, and is offered as the `help-how-to-sandbox` skill in Help mode.

### The container provider

When the layer loads on a server's host scope, it registers the `container` provider in
`po/workspace-sandboxes` and publishes the `po/workspace-containers` service. A contained server registers
nothing, so containers never nest.

At hub start, in the background:

1. `docker info` checks the engine. A missing or stopped engine leaves the provider unavailable, with the reason.
2. The host must supply an exact public `@agimon-ai/po-cli` CLI version. Without one, the provider is unavailable.
3. If a workspace uses the provider, Po builds `po-sandbox:<digest>` only if missing. The image includes that exact
   CLI release and its catalogue, plus Node 24, git, procps, ripgrep, corepack, and the headless cloak browser
   and its libraries and fonts. The digest includes both the Dockerfile and CLI version.
4. Po adopts a running container only if its owner, workspace, image and Artifacts shelf match. Otherwise, after
   the new image is ready, Po replaces the container without deleting named volumes or the sandbox Po home.
   Stale `*.po-v4.lock` files are cleared only when no container for that workspace runs.

Each container runs the baked `po-server` and mounts the workspace at its own path and
`P = ~/.po/sandboxes/<workspace>` at its own path with `PO_HOME=P`, so conversations and artifacts stay on host
disk. Package caches, worktrees and the container home live in named volumes. The container publishes one port on
host loopback only, runs with `--cap-drop=ALL`, `no-new-privileges` and a pid limit, and gets no credentials, no
hub token, no engine socket, and no part of the host `~/.po` beyond `P`, the shared host Artifacts shelf, the three seed files
(`presets.yaml`, `domains.yaml`, `config.yaml`, read-only) and its own token file (read-only).

The real outer host Artifacts shelf (`<outer agent directory>/po-host-artifacts`) is mounted read-write at
`/po-home/po-host-artifacts`, admitted through `PO_HOST_ARTIFACTS_DIR`. Only that folder is shared, not the
outer agent directory. Containers missing this mount contract are replaced while keeping their named volumes.

Every container runs with `--user`: the host user on Linux, `1000:1000` elsewhere (Docker Desktop maps it to the
host user on shared folders). A new runtime or git volume is first mounted on a world-writable image folder, so it
stays writable for that user, as the `/po-home` volume is.

Containers outlive the hub process: a reload, an idle restart (exit 75) or a crash leaves them running, and the
next start adopts them. A clean user stop stops them: the provider's `onCleanStop` hook in
`po/workspace-sandboxes` calls `stopAll`. `po/workspace-containers` also exposes `stop` for switching the sandbox
off.

## Requirements

- Node.js 24 or newer
- Docker or a compatible engine, with network access to the image and package sources for the first build
- A host CLI version published to the public npm registry

## Install

```bash
npm install @agimon-ai/po-sandbox
```

## Enable the sandbox

`po init` defines the `sandbox` layer and selects it in `copilot`. To use it in another preset, append `sandbox` to its existing `layers`, keeping its other fields and layer order. If you override a home preset in `.po/presets.yaml`, copy the full entry first. For example, this adds it to the seeded `minimal` preset:

```yaml
preset:
  minimal:
    description: Lean preset with Team delegation and persistent tasks.
    layers: [team, task, llm, workflow, calendar, sandbox]
```

In **Settings > Workspaces**, select the workspace and under **Defaults > Where sessions run**, turn on **Run in container** and confirm. Start a new session and check it with the command below.

## In-session command

```text
/po-sandbox
```

Reports whether the current session runs inside a sandbox container (the server's
`po/sandbox-identity` says it is contained) or directly on the host. The package also publishes a
session-scoped `poMcp` entry for remote MCP hosts.

## Brokered providers

When a session's admitted environment names brokered providers (`PO_BROKER_PROVIDERS`) and a
broker route (`PO_BROKER_SOCKET` or `PO_BROKER_ADDRESS`), the server plugin overrides those
providers' base URLs so requests go through the broker. The session's credential variables are
expected to hold the broker's session token, not the real key. With no broker route the layer
changes nothing.

How a container reaches the broker depends on the engine:

| Host                          | Transport                                   | Why                                                                                |
| ----------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------- |
| Linux                         | Unix socket, bind-mounted, owner-only       | Container and host share a kernel, so no port is needed                            |
| macOS, Windows, any VM engine | Loopback TCP through `host.docker.internal` | A container in a virtual machine cannot connect to a mounted host socket (ENOTSUP) |

A socket route goes through a loopback bridge inside the container, because no SDK can dial a
socket path. A TCP route is addressed directly.

## Current limits

- Nothing starts a credential broker for a workspace container; its model calls use the host's model gateway.
- The broker carries a curated provider list. OAuth subscription logins are not brokered.
- A host `*_BASE_URL` override is dropped rather than used as the broker's upstream.

## Development

Run from this package directory in the workspace:

```bash
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-sandbox
```

To exercise a real Docker boot with an exact published CLI release, set `PO_SANDBOX_CLI_VERSION` to that release
and run `PO_SANDBOX_REAL_BOOT=1 pnpm test-system` from this package. If Docker uses a non-default context,
pass `DOCKER_CONFIG` explicitly because the test sets a temporary `HOME`.

Maintained by [Agimon](https://agimon.ai/about).

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
