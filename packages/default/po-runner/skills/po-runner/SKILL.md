---
name: po-runner
description: 'Manage long-running commands started by bash: dev servers, watchers, builds, tails, and anything that prompts for input. Trigger when a command needs to outlive the current turn, when bash output was truncated, or when a background process needs to be inspected, followed, given input, or stopped.'
---

# po-runner

`bash` supervises what it starts and saves its complete output automatically.
Use `discover({ namespace: 'runner' })` and the typed `runner` namespace in code
mode to inspect and control it. The standalone CLI remains the fallback.

## Backgrounding

- Bash automatically moves long work to the background after 60 seconds
  (`PO_RUNNER_BG_THRESHOLD_MS`). If a Node host cap is full, Bash returns the
  `sequence-*` ID as soon as it queues, before any process or log exists. Use
  that ID to inspect or stop it. A full queue returns an error. Queued commands
  are not replayed after restart.
- Pass `background: true` for long-lived services such as dev servers, watchers,
  or `tail -f`, not for verification commands.
- Pass `interactive: true` when the last stage needs terminal input. Once it is
  running, use its stage runner ID with `po-runner input <id> --text <text>
  --enter`, or use Runner Space. Input is unavailable while queued.
- `timeout` applies to each stage after it starts, including after promotion.
  Time waiting for a host slot does not count.
- Pass `name` to choose the runner name. A name already in use gets a numbered
  suffix.

## Sequential checks

Pass an array such as `command: ['pnpm build', 'pnpm typecheck', 'pnpm test']`
to run separate commands sequentially and stop on the first failure. Every
stage has its own log; the result lists all attempted log paths and returns
only the last executed command's trimmed output. Only the final stage can be interactive.
Each stage starts a fresh shell in the session cwd, so `cd` and `export` do not
carry over. Keep mutations separate from verification. A long sequence is one
supervised aggregate, not permission to start later stages before actual exit.

Inspect IDs with `runner.status({ id })` and `runner.logs({ id, lines: 100 })`.
Use `runner.list()`, `runner.stop({ id, reason })`, `runner.stopAll({ reason })`,
and `runner.input({ id, text, enter: true })` for session-owned controls. Sequence
IDs expose the manifest and guarded final result; their stage IDs address actual
process logs. Check status before retrying an interrupted call.

## Host capacity

Node hosts configure `runner.maxHeavyJobs` and optional `runner.commandCaps`
in `${PO_HOME:-~/.po}/config.yaml`. Named caps match literal command names;
work can count against more than one cap. Settings are host-only and take effect
on restart. `PO_RUNNER_MAX_HEAVY_JOBS` overrides the built-in heavy-job limit.

## CLI fallback

Without code mode, invoke the CLI through Bash. Do not relaunch the original
command to recover output. The CLI inherits `PO_SESSION_ID` and the admitted
`PO_SESSION_TEMP_DIR`; it only accesses that session's runners. A manual shell
without session ownership fails closed.

Inspect `po-runner --help` and `po-runner logs --help` for installed syntax.
Use `po-runner list` to find work, then use the unique ID returned by `bash`
with `po-runner status <id>` and `po-runner logs <id>`. Check status before
sending input or stopping work. Use `po-runner stop-all` only when all active
work in this session should stop.

## Rules

- **Read the log, do not re-run the command.** When output is truncated, the
  full text is already on disk. Use `po-runner logs <id>` or standard file
  search tools against the reported path.
- **Read the truncation notice before reading the file.** It states the real
  file size and line count, so you do not read past the end.
- **CLI access is session-scoped.** `list`, direct ID commands, and `stop-all`
  only access runners owned by the inherited Pi session.
- **`input` needs `interactive: true`.** A normal runner does not expose stdin.
- **Stop what you no longer need.** Everything still running is stopped when
  the session ends, but a forgotten dev server holds a port until then.
- **Completion delivery depends on the client.** Local Po can notify its
  agent, but remote MCP callers must not assume that this wakes their chat.
  Use a bounded status or log read when needed. Do not sleep or poll in a loop,
  promise automatic continuation, or report a running command as completed.
- **Do not pipe to head or tail.** Results are already bounded and the full log
  is on disk. A tail pipe also leaves the live log empty until the command
  exits, which blanks the log pane in Runner Space.

## Where things live

All runner files, including full command logs, process metadata, sequence
manifests, and cancellation files, live beneath the host-admitted session temp
folder. Session removal, restart, or termination stops processes and removes
runner files and registry entries, including after owner hard kill. Compaction
does not remove them. Save important deliverables to the session artifact folder.

RMUX is bundled for supported macOS and Linux platforms. Non-interactive runs
fall back to a supervised subprocess when RMUX is unavailable; interactive runs
require RMUX. Eligible simple commands use a command-specific RTK stdin filter
after completion. Compound shell commands and unsupported formats keep bounded
raw output.

`SPC r l` opens Runner Space. Escape returns from logs or an attached terminal.
