# @agimon-ai/po-runner

Supervised shell execution for Po: sequential checks, interactive input, background processes, and complete command logs.

`po init` includes Runner in `default.packages` in `~/.po/presets.yaml`. The checkout’s `.po/presets.yaml` can override the home config. Move it to a named layer to select it only in particular presets.

## Requirements

- Node.js 24 or newer and `/bin/bash`.
- macOS or Linux on arm64 or x64 for bundled RMUX and RTK. Linux RMUX and arm64 RTK require compatible glibc and a system loader; x64 RTK uses a static musl build.

Panes use bundled RMUX, then `rmux` on PATH, then `tmux`. Without a pane backend, non-interactive commands fall back to a supervised subprocess; interactive commands require a pane backend. Install Runner rather than its optional platform packages directly.

## Run commands

Always pass `command` as an array:

```json
{
  "command": ["pnpm build", "pnpm typecheck", "pnpm lint", "pnpm test"],
  "name": "verification",
  "timeout": 120
}
```

Entries run sequentially in fresh shells and stop at the first failure. Each has its own timeout and full log. `cd` and `export` do not carry between entries. The response lists attempted log paths and only the last executed command's bounded output.

Commands still running after the default 60-second threshold become supervised runners. Use `background: true` to detach immediately, for example for a dev server. Use `interactive: true` only when terminal input is needed; it applies to the last command only. For an interactive sequence, use the returned stage runner ID for input, not the sequence ID.

An agent-watched native runner retains background-work ownership until its completion notification is admitted. Receiving a runner ID is not evidence that the command succeeded or its enclosing workflow finished.

## Inspect and stop work

With code mode, discover the `runner` namespace and use its `list`, `status`, `logs`, `input`, and `stop` methods. `stopAll` stops this session's active work. Reads are snapshots, not live streams. Check status before retrying, and distinguish requested cancellation from confirmed termination.

Check `po-runner --version` and `po-runner --help` outside a session. Use `po-runner logs --help` for log options.

Without code mode, use the standalone CLI from the owning Po session, which supplies `PO_SESSION_ID`:

```bash
po-runner list
po-runner status <runner-id>
po-runner logs <runner-id>
po-runner input <runner-id> --text "y" --enter
po-runner stop <runner-id>
```

Input requires a running interactive RMUX or tmux process. Stop servers and watchers when no longer needed.

## Logs, output limits, and configuration

Runner files live below the session's host-admitted temporary directory. Compaction does not remove that evidence; session removal, restart, or termination does. An external observer handles owner hard-kill cleanup. Save important deliverables to session artifacts, not Runner's temporary logs.

In Po Home, log and terminal followers drain the remaining output after a command exits. A missing producer completion marker is reported as incomplete after a short grace period. Completed interactive panes can still be read, but cannot accept input. Very long lines may be shortened in the live log view; the saved log still holds the original bytes.

Do not redirect output to a file or pipe it through `head` or `tail`: Runner already saves the raw log. Long tool responses show opening and closing excerpts with a dropped-span marker. Byte, line, and estimated-token ceilings all apply; whichever binds first wins. Successful commands receive smaller excerpts than failures. Some error lines are rescued from the omitted span, but the excerpt is not complete diagnostic coverage. Inspect the saved log before rerunning a failed command.

Configuration precedence is per-command pragma, environment, trusted-project settings, then defaults. A command can request a wider excerpt on its first line:

```bash
# @po: {"maxResultBytes": 32768, "maxResultTokens": 8192, "maxResultLines": 300}
pnpm build
```

Trusted projects may use `.pi/po-runner.json` for result ceilings, excerpt ratios, and additional error patterns. Unknown keys and invalid values are reported; numeric ceilings prevent a project file flooding the model context. `PO_RUNNER_RESULT_MAX_BYTES`, `PO_RUNNER_RESULT_MAX_TOKENS`, and their `PO_RUNNER_SUCCESS_*` counterparts override project defaults. Changing only the byte ceiling will not help when another ceiling binds.

Commands use the admitted session environment and the operating system user's privileges. Logs can contain prompts, source, credentials, and other secrets. Protect access and retention accordingly. Supervision is not an OS sandbox.

## Optional processing and shared admission

RTK filters conservatively recognized single commands after the raw log is saved. Compound commands, pipelines, redirects, unsupported formats, or logs above its 10 MiB input limit return bounded raw output. A missing, incompatible, or failed RTK binary also falls back to raw output without changing the command's exit status. Unrunnable spawn failures disable further attempts for that processor instance; missing-path resolution and ordinary processing failures do not.

The server shares a bounded command queue across sessions and workspaces. The host `config.yaml` can set `runner.maxHeavyJobs` for recognized build, test, lint, and typecheck commands, and `runner.commandCaps` for named limits on executable basenames. `PO_RUNNER_MAX_HEAVY_JOBS` overrides the host setting; the server queues heavy jobs at the RAM reserve and reduces worker defaults under actual CPU or memory pressure. Standalone runs default to 2. Noninteractive worker defaults adjust at launch; explicit worker settings win. These are admission limits, not OS CPU quotas.

If a Bash command must wait for capacity, Bash can return a `sequence-*` ID before any process starts. Use that ID for status, logs, and stop. The queued stage has no logs or terminal input until its process is registered. Waiting does not count toward the per-command timeout. A full queue rejects the launch. Once a process starts, it holds capacity until verified exit; stopping a queued sequence cancels it before launch. Unfinished sequences are marked interrupted on restart and are not replayed. Remote MCP callers poll for completion.

## Package-owned launches

`readPoRunnerLaunch(context)` from `@agimon-ai/po-session/runnerLaunch` reads the calling session's `po/runner-launch` service. Its operations stay session-local. Optional `forOwner()` takes no owner argument: it routes the same operations to the workflow's trusted owner session, or the current session otherwise. Check that method exists when supporting older builds.

Owner-routed starts suppress agent wake-up and join the owner's supervision. They survive the workflow child, but stop with their owner. Missing, closed, or incompatible owners refuse the launch before spawning; there is no fallback to the child. Releasing the child cancels its own starts before handoff and subscriptions, not handed-off owner work.

## Native artifacts and development

RMUX is dual-licensed under MIT or Apache-2.0. RTK v0.45.0 is Apache-2.0. Platform packages contain executables and export package metadata only; their READMEs retain upstream provenance.

From a repository checkout, run `pnpm runner:fetch` to materialize missing binaries and `pnpm runner:check` to verify them against the pinned checksums. Expect the check to exit successfully when all payloads match. This checks file integrity, not runtime compatibility.

| Platform     | RMUX                                                                                                   | RTK                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| darwin-arm64 | [RMUX](https://github.com/agimon-ai/po/blob/main/packages/utils/po-runner-rmux-darwin-arm64/README.md) | [RTK](https://github.com/agimon-ai/po/blob/main/packages/utils/po-runner-rtk-darwin-arm64/README.md) |
| darwin-x64   | [RMUX](https://github.com/agimon-ai/po/blob/main/packages/utils/po-runner-rmux-darwin-x64/README.md)   | [RTK](https://github.com/agimon-ai/po/blob/main/packages/utils/po-runner-rtk-darwin-x64/README.md)   |
| linux-arm64  | [RMUX](https://github.com/agimon-ai/po/blob/main/packages/utils/po-runner-rmux-linux-arm64/README.md)  | [RTK](https://github.com/agimon-ai/po/blob/main/packages/utils/po-runner-rtk-linux-arm64/README.md)  |
| linux-x64    | [RMUX](https://github.com/agimon-ai/po/blob/main/packages/utils/po-runner-rmux-linux-x64/README.md)    | [RTK](https://github.com/agimon-ai/po/blob/main/packages/utils/po-runner-rtk-linux-x64/README.md)    |

Run this package's `build`, `typecheck`, `test`, and `lint` scripts from its directory. Public factories and host integration subpaths are declared in [package.json](package.json).

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
