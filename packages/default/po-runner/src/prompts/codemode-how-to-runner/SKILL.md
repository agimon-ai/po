---
name: codemode-how-to-runner
description: 'Inspect supervised shell commands, read complete saved logs, send interactive input, and stop processes or sequential command groups through the runner namespace in code mode.'
---

# Use Runner from code mode

Runner supervises commands started by `bash`, saves their complete output, and keeps their identity outside the transcript. Use the `runner` namespace for inspection and control instead of starting another shell just to invoke the CLI. Read the base `how-to-codemode` guide for execution basics.

Start with `discover({ namespace: 'runner' })` for current signatures and result types. Calls are session-owned: IDs from another session are refused. Subagents in this session share its runners.

## Start work with Bash

Keep using the `bash` tool to launch commands. Always pass `command` as an array, including `["one command"]`. Use `interactive: true` when only the last command needs terminal input; earlier commands remain noninteractive.

Use `background: true` only for long-lived services such as dev servers and watchers. Such a service does not hold the session: queued messages still run, nobody waits for it, and you are not woken when it exits. Never set `background` for tests, builds or migrations, however slow. Without it they move to the background after 60 seconds, hold the session as awaited work, and wake you with the result when they finish.

Do not pipe or redirect command output to a file, `head`, or `tail`. Runner saves full logs automatically and already bounds the returned output.

For dependent checks:

```json
{
  "command": ["pnpm build", "pnpm typecheck", "pnpm lint", "pnpm test"],
  "name": "verification"
}
```

The commands run separately, in order, stopping at the first unsuccessful command. Each has its own full log. The result lists the attempted logs and only the last executed command's trimmed output. A launch failure may have no log file.

`timeout` applies to each command after it starts, even after promotion. Time waiting for a host slot does not count. Every command uses a fresh shell in the session's working directory: `cd` and `export` do not carry into the next entry. Keep repository mutations, such as merges, separate from verification.

A long or queued Bash call continues as one supervised sequence, even for a single command. When admitted to the queue, Bash returns a `sequence-*` ID before a process exists. Keep it for `runner.status`, `runner.logs`, or `runner.stop`; a full queue returns an error instead. Local implicit handoff delivers one aggregate completion report. Explicit background and remote MCP do not wake the session. Remote MCP provides CLI polling instructions.

Only the host can set `runner.maxHeavyJobs` for heavy commands and `runner.commandCaps` for individual executables. A stage gets its own runner ID only after spawn. A host restart does not replay queued commands.

## Inspect without restarting

```ts
return await runner.list();
```

```ts
const status = await runner.status({ id: 'returned-id' });
const logs = await runner.logs({ id: 'returned-id', lines: 100 });
return { status, logs };
```

`list`, `status`, and `logs` read state. `list({ all: true })` includes retained history. `logs` accepts `lines` (or `tail`) for the trailing line count. A running sequence reports its ordered stages; read a stage's ID for its individual output. A completed sequence exposes only its guarded `result`, including whatever manifest the result policy allows. Reads are finite snapshots, not streaming follows. Filter large logs rather than returning everything to the model.

Report started, passed, and failed stages with their IDs. Check status before retrying a failed or interrupted tool call. Do not sleep in a polling loop or report running work as complete.

If the same command fails the same way three times in a row (for example the same `nonzero_exit`), `exec` appends a non-blocking `[recovery-limit]` note. Stop rerunning it unchanged: read the log, fix the cause, or ask the person.

## Change state deliberately

```ts
return await runner.input({ id: 'interactive-id', text: 'y', enter: true });
```

Input requires a running interactive RMUX or tmux process, not a sequence or ordinary subprocess. With `interactive: true`, control returns when the final stage starts or when the sequence queues. Input is unavailable while queued. Inspect the final stage's runner ID and logs once it starts, then send input to the stage ID, not the sequence ID. An interrupted input call may already have delivered text, so do not blindly resend it.

```ts
return await runner.stop({ id: 'unused-id', reason: 'verification finished' });
```

`stop` and `stopAll` change state. Stopping a sequence cancels pending stages and stops its active child. A requested stop is not confirmed termination. Stop work you no longer need, and preserve logs when investigating failures.

Cancelling an inspection does not stop supervised work. Background sequences outlive the originating tool call, but not the owning session. Owner loss does not replay pending commands automatically.

## Storage and fallback

All runner files, including logs, process metadata, sequence manifests, and cancellation requests, live beneath the host-admitted session temporary directory. They are temporary evidence, not durable artifacts. Save important deliverables to the session artifact folder. Do not invent storage paths.

Do not redirect managed output just to save it, or pipe it to `head` or `tail`: Runner already saves the full log and bounds the returned excerpt. When output is truncated, inspect the saved evidence instead of rerunning the command.

Without code mode, the standalone `po-runner` CLI remains available through Bash. The existing Help guide documents its flags and host setup.

## Po Cloud

On Po Cloud (the Cloudflare Worker) there is no Runner and no `runner` namespace. When the session has a container, `bash` runs each command there in order, in the foreground, stopping on the first failure:

- The first command after about five minutes idle starts the container and takes a few seconds.
- `/workspace` is the folder shared with the session's files. Files there persist; processes, background jobs and anything outside `/workspace` do not. Writes from a command that crashes the container can be lost.
- `background` and `interactive` are refused. Long work must finish within the command's timeout.
- Outbound HTTP and HTTPS go through the session's network policy: private hosts and IP addresses are refused, and `authorization` headers are dropped.
- A daily container allowance and a limit on running containers apply. When `bash` says it is used up, tell the person; do not retry in a loop.

Without a container, `bash` reports that no runner is available.
