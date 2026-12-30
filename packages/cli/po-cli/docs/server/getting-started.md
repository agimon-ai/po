# Start a headless host

`po-server` owns agent execution and scoped server plugins. Use it directly for an authenticated client, or let Po Web start and supervise it.

## Install and launch

Requires macOS or Linux, Node.js 24 or newer, `mktemp`, `openssl`, and private storage for the listener token and session state.

```bash
npm install -g @agimon-ai/po
po init
po sync

token_file="$(mktemp)"
printf '%s\n' "$token_file"
(umask 077; openssl rand -base64 32 > "$token_file")
po-server --auth-token-file "$token_file" --name work -- --preset copilot
```

Keep the token outside the repository. The server reads and trims it but does not create or protect the file. The default listener is loopback port `7533`; `--web 9000` selects another port. Server options precede `--`; later arguments configure the embedded harness.

Use `--no-session` to start without an initial session. Clients can then create sessions in admitted workspaces. Server parsing accepts `--auth-token-file`, `--no-session`, `--safe-mode`, `--name`, `--session-id`, `--web`, `--host`, `--contained`, and `--workspace-id`; the port option is not `--web-port`. `--host <address>` selects the bind address (non-loopback addresses require `--contained`). `--contained` marks a server running inside a workspace container, and `--workspace-id <id>` (valid only with `--contained`) binds that contained server to a specific workspace ID.

New supervised server workers default V8 old-space to 10 GB unless `NODE_OPTIONS` supplies an explicit heap setting. This is neither an RSS cap nor reserved memory.

## Recover with Safe Mode

If an optional package stops the server from starting or working, restart it with `--safe-mode`:

```bash
po-server --auth-token-file "$token_file" --no-session --safe-mode
```

Only the fixed host packages load. Every package and extension your presets select stays off, including code mode, Plan mode, templates and workspace sandboxes. A sandboxed workspace stays unavailable rather than running on the host. A session with an active mode, such as Plan or Goal, stays closed in Safe Mode because the package that applies its limits is not loaded. This covers automatic recovery and Wake, and a new session that asks for a mode is refused. The saved session does not change, so it opens in the same mode after a normal start. You can still read its transcript and start new sessions.

Safe Mode lasts for one launch. It stays on when that launch restarts itself after a crash or a recycle, and hot reload still works for the packages that loaded. It does not change your presets, workspace trust or approvals. Stop the server and start it without the flag to return to normal.

## Configuration and readiness

From another terminal, open `http://127.0.0.1:7533/api/health` (use the selected port if different). Expect JSON with `ok: true`, `role: "hub"`, and `protocol: 1`. This public endpoint checks that the listener responds, not that a bot has reopened or a model is usable.

A host resolves configuration for host, workspace, and session scopes. Worktree sessions use their workspace's composition. Synchronization prepares packages and shared artifacts; the server reads that prepared state and can request automatic background sync. Missing optional capabilities are reported rather than guessed from another module directory. Required selected-package failures prevent the affected scope from becoming ready.

Rebuild a changed package and synchronize when its installation or shared builds need refreshing. New sessions use selected content-addressed entries. Running sessions keep their loaded code unless an explicit supported reload replaces it; browser reconnects do not do that.

## Add the browser interface

Install the presentation package with `npm install -g @agimon-ai/po-web`. Choose one path:

- **Let Po Web supervise:** stop the standalone server with Ctrl+C, then run `po-web`. Open the URL it prints. By default it serves the UI on `7533` and starts its own authenticated child on `7534`.
- **Attach to the running server:** keep it on `7533`, replace the token path below with the path printed in the first terminal, and choose a free UI port (for example `7535`).

  ```bash
  token_file='/path/to/private/token'
  po-web --headless-url http://127.0.0.1:7533 --headless-token "$(cat "$token_file")" --port 7535
  ```

  Open the URL Po Web prints, then open the `work` session created by the standalone server. Seeing the browser shell alone does not verify attachment. No child is started in this mode. The token is visible in the presentation process's arguments but is not embedded in browser assets.

Pairing and remote-device policy belong to the headless remote runtime; a raw listener token is not a browser pairing flow.

## Stop and recover

`SIGINT` and `SIGTERM` stop owned work and release server resources and storage ownership. A normal stop leaves the SQLite session store available for resume. Earlier legacy headless sessions are not converted; their files remain untouched.

A history ownership conflict or required-package startup failure is a readiness error. Do not work around it by opening a second writer or selecting an unrelated module set. Inspect notices and the affected session's state before retrying work.

See [Lifecycle](lifecycle.md), [Client protocol](ipc.md), and [Security](security.md).
