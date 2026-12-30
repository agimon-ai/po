---
name: help-how-to-sandbox
description: 'Set up workspace sandboxes (system, unkernel MicroVM, container): check each backend, switch a workspace on, verify where a session runs, and troubleshoot failures.'
---

# Set up and troubleshoot workspace sandboxes

Use this when the person wants a workspace's sessions to run in a sandbox, when the "Run in a sandbox"
switch is unavailable or failed, or when they ask whether a session is really contained. Diagnose first.
Installing dependencies, building, switching a workspace and restarting Po all need the
person's approval; Help mode is not approval.

## What it does today

- One sandboxed Po server per sandboxed workspace, on the computer that runs Po.
- A new session of a sandboxed workspace is created inside its sandbox. When the sandbox cannot be reached the
  session fails; it never falls back to the host.
- Switching on moves the workspace's saved sessions into the sandbox. A session that is running on the host at
  that moment stays on the host until it closes.
- Switching off stops the sandbox and moves its sessions back to the host.
- Conversations and artifacts stay on host disk, under `<Po home>/sandboxes/<workspace>`. Model calls go
  through the host's model gateway, so provider credentials stay on the host.

## Backends

The default is the first available backend in this order. A workspace can pick one by id.

| Id          | What runs where                                                                                       | Needs                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `system`    | The host's own Po install under Seatbelt (macOS) or bubblewrap (Linux), as your user.                 | Po installed from npm at an exact published version. Linux: `bwrap`. Not on Windows.        |
| `unkernel`  | A Linux guest in a WebAssembly MicroVM. The runner itself runs under `system` when that is available. | The optional `unkernel` package beside Po, Node 24, network for the first boot.             |
| `container` | One Docker container per workspace, built from the published Po CLI version.                          | `docker info` succeeds with the `PATH` and `DOCKER_HOST` Po runs with; network first build. |

### Prerequisites for every backend

1. **The package is selected.** `@agimon-ai/po-sandbox` must load on the host: listed in the default packages
   or in a layer of the active preset in `presets.yaml`. `po init` writes a `sandbox` layer into the `copilot`
   preset. Keep unrelated preset settings as they are.
2. **The host uses a published Po CLI version.** No backend falls back to `latest`.

### system

- Writable: the workspace, `<Po home>/sandboxes/<workspace>` and the Artifacts shelf. Host credentials
  (`~/.ssh`, `~/.aws`, Keychains, `auth.json`, `models.json`, other sandboxes' tokens, `docker.sock`) are denied.
- It shares the host kernel, user and loopback. Po checks which process owns the sandbox port before it sends
  the sandbox token. On macOS the sandbox may not bind the hub port.
- It runs the host's live Po install: upgrading Po on the host upgrades running sandboxes on next start.
- No detached log sink runs inside (`PO_SANDBOX_NO_LOGSINK=1`). Browse is not bundled.
- Ubuntu 23.10 and later: AppArmor blocks unprivileged user namespaces. Allow them for `bwrap` with an AppArmor
  profile, or use another backend.

### unkernel

- The guest gets only the workspace, the sandbox folder, the shelf and a read-only token. It cannot reach host
  loopback, the gateway address or link-local metadata.
- The first boot downloads a Linux distro and npm-installs Po into a per-workspace disk under
  `<Po home>/sandbox-disks/unkernel`. Measured on an Apple Silicon Mac: the guest boots in seconds, but the first
  Po install took over 13 minutes on a slow registry path. Later starts reuse the disk.
- Memory is capped at 2048 MiB. No log sink daemon and no Browse run in the guest. Host file changes can take
  about a second to appear in the guest.

### container

- Workspace, session and Artifacts mounts are writable; the runtime is read-only; the engine socket and host
  credentials are not mounted. Worktrees made in the container stay in the Docker volume (`P/runtime`, `P/git`)
  when you switch to another backend.
- Po checks Docker again every 30 seconds while it is unavailable. When the host's CLI version changes, Po
  builds the new image before replacing old containers. Their data stays.

## Switch a workspace on and check it

1. Settings, Workspaces, pick the workspace, Defaults, "Where sessions run", turn on "Run in a sandbox" and
   confirm. The first start of `container` or `unkernel` can take minutes.
2. Start a new session in that workspace and run `/po-sandbox` in it. "Sandboxed session" means it runs in the
   workspace sandbox. "Host session" means it runs on the host.
3. The workspace being switched on is not proof for one session: check the session itself.

## Troubleshoot by the reason shown

| Reason                                                                          | What to do                                                                                                                     |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| No sandbox provider is loaded.                                                  | The package is not selected on the host, or it failed to install. In Help mode `selfImprove.plugins()` lists install failures. |
| ... requires an exact public Po CLI version from the host.                      | Use a published Po CLI release.                                                                                                |
| The system sandbox needs Po installed from npm (not a source checkout ...).     | Install Po with `npm i -g @agimon-ai/po@<version>`, or pick `container`.                                                       |
| The system sandbox is not available on Windows.                                 | Pick `container` (Docker). Neither `system` nor `unkernel` is supported on Windows.                                            |
| bwrap could not create a sandbox ...                                            | Install bubblewrap. On Ubuntu 23.10+ allow unprivileged user namespaces for `bwrap` (AppArmor).                                |
| Another process answers on the sandbox port; the token was not sent.            | Another program took the port. Stop it or wait, then choose "Try again".                                                       |
| The unkernel sandbox needs the optional unkernel package installed beside Po.   | Install the `unkernel` version Po pins next to Po, then wait for the next check.                                               |
| This Node cannot run unkernel ...                                               | Run Po with Node 24 or later.                                                                                                  |
| Docker is not installed, or it is not on the PATH Po runs with.                 | Install Docker, or fix the `PATH` Po starts with. Wait for the next check.                                                     |
| Docker is installed but not running.                                            | Start Docker. Wait for the next check.                                                                                         |
| Building the workspace container image failed, or Starting the container failed | Read the engine's detail after the colon, fix it, then choose "Try again".                                                     |

"Wait for the next check" applies while the switch is unavailable. "Try again" applies after a failed switch.
After a failed switch-on the workspace can stay marked as contained, so its new sessions do not start until
the sandbox starts or the switch is turned off.
