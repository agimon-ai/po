---
name: help-how-to-runner
description: Use Runner CLI controls to supervise shell commands, inspect complete session-temp logs, provide interactive input, and stop background runs.
relations:
  - kind: references
    skill: help-how-to-tool
---

# Use Po Runner

Use Runner for shell work that may outlive one tool call, needs complete logs, or requires later inspection and control. When code mode is available, discover the typed `runner` namespace and use the pinned `codemode-how-to-runner` guide instead of spawning the CLI.

## Launch work

- Use the Runner-provided `bash` tool with `command` as an array, including for one command.
- Let short commands return inline. If a host cap is full, Bash returns a `sequence-*` ID as soon as it queues. Use that ID to inspect or cancel the sequence. If the queue itself is full, Bash returns an error instead.
- Set `background: true` for long-lived services such as dev servers or watchers, not for verification commands.
- Set `interactive: true` only when the last command needs terminal input. Input is unavailable while queued. Once the last stage starts, send input to its runner ID, not the sequence ID.
- `timeout` applies per command after it starts, even after sequence promotion. Queue time does not count.
- Commands run in separate fresh shells sequentially and fail-fast. They do not share `cd` or `export`, save every stage's log, and return only the last executed command's trimmed output. Keep mutations separate from verification.
- Do not pipe or redirect output to a file, `head`, or `tail`. Runner saves full logs automatically and already bounds returned output.

## Inspect and control work

For remote MCP, run the following commands through `bash`. They inherit the
bound session; do not supply another session ID. `/runners` is a local session
command, not a shell command or remote tool. For direct control, use:

```bash
po-runner list
po-runner status <runner-id>
po-runner logs <runner-id> --lines 100
po-runner input <runner-id> --text "y" --enter
po-runner stop <runner-id>
po-runner stop-all
```

Input requires a running interactive process backed by RMUX or tmux, never a sequence. Preserve the returned identifier because it remains usable after transcript compaction. Sequence IDs expose stages and their actual log paths; stage IDs address process logs.

## Configure host capacity

On Node hosts, set `runner.maxHeavyJobs` and optional `runner.commandCaps` in `${PO_HOME:-~/.po}/config.yaml`. Each named rule has an `id`, a positive integer `limit`, and a list of literal command names in `commands`. A command can count against several matching caps. These settings apply across the host's workspaces after server restart. `PO_RUNNER_MAX_HEAVY_JOBS` overrides `maxHeavyJobs`; the default is 2. The caps limit admitted commands, not subprocess CPU usage.

## Close the lifecycle

Remote MCP never receives runner completion notices, and a runner you start
does not resume your conversation when it ends. While a runner matters to your
task, check `po-runner status <id>` between steps of your own work and read
`po-runner logs <id> --lines 100`. Stop checking when State is completed, and
report a runner that is still running with its identifier. Do not promise
automatic follow-up or relaunch uncertain work.

- Inspect logs instead of relaunching a command whose status is uncertain.
- Stop watchers, servers, and failed interactive processes when they are no longer needed.
- Treat commands as running with the Po host process environment and the operating-system user's privileges.
- Treat logs as sensitive because they may contain prompts, source, output, or credentials.

Runner files live in the host-admitted session temporary folder. Compaction does not trigger cleanup. Queued commands are not replayed after restart. Save important deliverables to the session artifact folder.
