# Security and data boundaries

[Back to Po](../README.md)

Po runs locally on your machine by default. Nothing is exposed to the network unless you turn on remote access, actions gated by an approval policy pause for your decision, and optional workspace sandboxes isolate agent execution from the rest of your computer.

This page explains how Po protects your machine, credentials, remote connections, and data, along with the clear limits of each layer.

## Approvals and control

Sensitive actions do not run silently. Po separates routine work from actions that change your environment, expand permissions, or touch external systems:

- **Asynchronous approvals:** Tools that require your approval pause and record a request showing the exact action and its supporting evidence. The request waits until you respond, even if you go offline or restart Po.
- **Exact binding:** An approval applies only to the exact action, parameters, and evidence you reviewed. If material inputs change, Po asks again.
- **No implied consent:** Silence never approves a request, and interrupted operations after a crash never replay automatically.
- **Session-scoped extensions:** When an agent asks to enable an inactive workspace layer, you approve the exact package builds for that session. Rebuilt packages require fresh approval.

Approval policies apply per operation rather than acting as a universal firewall. Routine read-only operations and tools without an approval policy run directly under the session's permissions.

## Executable inputs

Extensions, plugins, hooks, MCP servers, workflows, and shell commands execute code. Treat them the same way you treat installing a local developer tool: review the source before enabling it.

Po enforces explicit trust boundaries before running code from a repository:

- **Explicit workspace trust:** `po sync` will not run local extension build scripts in a workspace until you explicitly trust that workspace by running `po sync` from it. Background sync never grants trust.
- **Host-only provider plugins:** Provider packages configured in `~/.po/config.yaml` are controlled by the host owner; workspace and session configs cannot inject them.
- **Host-only database models:** Model files named in `database.models` in `~/.po/config.yaml` run when the host owner prepares them. The server loads only the compiled copy the owner approved by digest, and stops the plugin if that copy changes. See [self-hosting](self-hosting.md#trusted-host-overrides).
- **Protected secrets:** Provider sign-ins and API keys are stored in `~/.po/agent/auth.json` and `models.json` with owner-only file permissions (`0600`). Pass secrets through [Po Vault](../packages/foundations/po-vault/README.md) or scoped credentials rather than chat messages or command arguments.

### Profile enrichment

Optional [profile enrichment](architecture.md#late-profile-enrichment) cannot satisfy a missing provider or override a workflow identity mismatch. Hooks receive frozen selection metadata and a cancellation signal, not the prompt, environment, vault or provider connection. Patches cannot change identity, permissions, grants or settings. Keep credentials out of extension metadata.

A hook may supply a browser without provider credentials. To contribute secret references it must match the active provider, and that connection must explicitly approve the bundle through `authorizeEnrichedSecrets`. Browser aliases are limited to the browser's allowed origins. A proxy alias must match `browser.proxySecret`. Hooks cannot replace base or vault aliases, supply environment or input secrets, or target native applications. Failed authorization discards the bundle without disconnecting the provider. Secret delivery rechecks the base selection and overlay revision after asynchronous resolution so revoked aliases cannot deliver stale values.

## Isolation

By default, a local Po session runs under your operating-system user account so it can use your normal development tools. Workflow guardrails like Plan mode restrict which tools the agent can call, but they are not operating-system isolation.

When you want OS-level containment for a workspace, enable [workspace sandboxes](../layers/dev/po-sandbox/README.md). New sessions in a sandboxed workspace run inside an isolated boundary that limits writes to the workspace, sandbox directory, and Artifacts shelf while blocking access to host credentials (`auth.json`, `models.json`) and engine sockets.

Po selects the first available sandbox backend on your machine:

| Backend     | How it isolates a workspace                                                                                                                                             |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `system`    | macOS Seatbelt or Linux bubblewrap (`bwrap`) around the local Po runtime. Blocks writes outside the workspace and denies access to host credentials and engine sockets. |
| `unkernel`  | A Linux guest running inside a WebAssembly MicroVM. Blocks host loopback and local metadata endpoints while exposing only the workspace and Artifacts shelf.            |
| `container` | A container with a read-only runtime and mounted workspace, session, and Artifacts directories. Host credentials and engine sockets are never mounted.                  |

**Limits to keep in mind:**

- Model API calls still route through the host gateway, and outbound network access is not blocked by default.
- Local OS-level sandboxing (`system`) is available on macOS and Linux, not Windows. See the [Platform Matrix](platforms.md) for OS-by-OS support.
- Sandboxes protect the host from a workspace; they do not protect files mounted inside that workspace from the agent working on them.

## Remote access

Remote access is off by default. Your Po host is not reachable from outside your machine until you explicitly enable remote access and pair a device.

- **Pairing requires host approval:** Scanning a QR code only requests pairing; you must confirm the new device directly on the host.
- **End-to-end sealed transport:** For QR-paired devices and private Cloud relay, Po pins the host's signing identity and seals requests so a relay sees only connection metadata and ciphertext sizes, never request paths, cookies, or message bodies.
- **Step-up confirmation for high-impact changes:** Routine prompting and tool approvals do not require a new biometric gesture on a paired phone. Changes that alter what assistants may do later without asking require a fresh biometric or passkey confirmation for that exact request.

When you use account-based session sharing across devices, signing in, joining a team, linking a computer, granting phone access, and sharing a session are five separate steps. Joining a team never exposes your local sessions, and new local sessions stay local unless you explicitly share them.

For protocol details on web transport, pairing proofs, and multi-host federation, see [Web security](../packages/clients/po-web/docs/security.md) and the [Po Mesh README](../packages/core/po-mesh/README.md).

## Data

- **Local by default:** Session transcripts, artifacts, and workspaces live on your host.
- **Model providers:** Configured model providers receive the prompts and tool context needed to answer your requests. Check your provider's retention policy.
- **Vault storage:** [Po Vault](../packages/foundations/po-vault/README.md) uses your OS keychain or hardware-backed storage when available, falling back to a local key file only on environments without a keychain.
- **Telemetry and logs:** Po's operational logs omit prompt text and tool bodies. Set `AGENT_TELEMETRY_DISABLED=1` or `OTEL_SDK_DISABLED=1` before launch to disable telemetry export completely.

## Deletion

- **Workspace files stay safe:** Deleting a session removes the conversation record and session artifacts; it never deletes files in your workspace.
- **Recovery window:** Local host session deletion keeps a seven-day recovery window before permanent removal (container sessions remove immediately).
- **Clean device unlinking:** Forgetting a computer on your phone clears local keys and cached data without touching your host's workspaces or sessions.
- **Independent cleanup:** External side effects (pushed commits, sent emails, third-party API writes) and retained provider logs must be managed in those external services.

## Bundled binaries

Two distribution surfaces bundle prebuilt native binaries:

- **npm Runner packages:** `packages/utils/po-runner-{rmux,rtk}-*/vendor/` ship prebuilt RMUX (`Helvesec/rmux`, for persistent terminal sessions) and RTK (`rtk-ai/rtk`, for command-output filtering) binaries fetched from upstream GitHub releases by `scripts/fetch-runner-binaries.mjs`. Every file is verified against a pinned SHA-256 checksum before it is written, and `node scripts/fetch-runner-binaries.mjs --check` verifies all payloads against those pinned checksums during CI and release preparation.
- **Po Desktop:** Maintained separately; bundles `cloudflared` (`cloudflare/cloudflared`) for optional remote tunnels and, on macOS arm64, `vercel-labs/agent-desktop` alongside Po's compiled `po-computer-use-helper` for semantic computer-use actions.

Report vulnerabilities in third-party binaries upstream and notify Po maintainers through the repository's **Security** tab so Po can pin a fixed release.
