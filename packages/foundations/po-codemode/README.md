# @agimon-ai/po-codemode

Discover typed capabilities contributed by other Po packages, then call them from a TypeScript script with `exec`.

Select this package through Po's package composition. It requires Node.js 24 or newer; optional Pi peer compatibility is declared in [package.json](package.json).

## Use

Call `discover({})` to list available namespaces and reusable scripts. Pass a namespace name to read its current TypeScript declarations, then use `exec` to call its methods. A namespace is available only when its owning package and required services are active.

Namespace summaries and the base `how-to-codemode` guide stay in the system prompt. Load the owning package's `codemode-how-to-<plugin>` skill for workflow guidance. Signatures come from `discover`, not a copied README example.

Scripts are saved under the session's temporary directory, and each result names the saved file. To fix a failed run, edit that file and rerun it with `run_script({ path })`; the rerun reuses the file instead of saving a copy. Import a listed script with `await (await import(specifier))(args)`. Foreground `exec` has a 30-minute default deadline and a 2-hour maximum. After 30 seconds, a main-agent caller on a host with session completion support detaches: the same run keeps going under its original approval policy, and a `po-codemode-finished` message follows. Stop it from the Runners card or with `exec_cancel`. `exec({ code, background: true })` starts the run detached immediately, for unattended work; only the main agent may pass it. Jobs are disposed when the session closes, with bounded shutdown. Stopping a generation does not cancel jobs. Scripts and background jobs do not persist after the session closes.

### Restricted child agents

For inherited, restricted code mode, use `discover({})` to see the child’s current operations. For example, Scout can call `files.read`, `files.grep`, `files.find`, and `files.ls`. It cannot write files or run shell commands. An agent separately granted `bash` can use foreground `shell.bash` with its own working directory and environment.

Restricted `exec` runs plain JavaScript in a bounded, JSON-only isolate (15 seconds by default, 30 seconds maximum). It cannot import modules, list or save session scripts, or run in the background. If the bounded runner is unavailable, it does not fall back to live server execution.

Namespaces declare who may call them. `when` hides a mode-gated namespace while the condition does not match, revokes members already bound to a running script, and starts a new activation generation when it turns back on. `access` sets `caller` (`main` by default, or `any`), `childScope` (`honors-run-child` or `session-only`), `effect`, `outputs` and per-member overrides; a restricted child sees a namespace only when it is `portable`, `caller: 'any'` and has a `childScope`. In bounded runs (`run.bounded`) each JSON value is capped at 1 MiB, so members call `run.record` and then send images with `run.emitImage` instead of returning base64.

## Verify

Call `exec({ code: "return 'done';" })` in a Code Mode session. Expect `done`.

## Imports and execution limits

On Node hosts, `await import('npm:is-number@7')` installs through Po's package manager and returns the module namespace. Names, scopes, versions, ranges, tags and subpaths are supported. The store applies its two-day release-age policy, with exact and locked versions exempt; lifecycle scripts are skipped. A first install may need a larger `timeoutMs`.

Imported packages run with full Node authority, not OS isolation. Native code is not preemptible, package resources are not automatically closed, and cancellation cannot stop an installation already in progress. Constructors work with `new`; subclassing and `instanceof` are unsupported. Edge hosts cannot import npm packages. Script globals omit `fetch`, `require` and `process`.

`fs`, `fs/promises` and `path`, with or without `node:`, keep the session mappings where available. Other built-ins, such as `await import('node:crypto')`, need an explicit `node:` prefix, a Node host and `bash` on the applied session tool surface. Remote MCP callers and edge hosts cannot use those additional built-ins.

Set `deniedImports` on the `@agimon-ai/po-codemode` package config to refuse direct imports, for example:

```yaml
packages:
  - name: '@agimon-ai/po-codemode'
    config:
      deniedImports: ['node:child_process', 'node:worker_threads']
```

Each name matches exactly and also blocks slash-delimited subpaths. A later setting replaces the array; `[]` clears it. Refresh the session configuration after editing it. The session fs and path mappings are exempt and cannot be listed.

These checks are not a security sandbox. They control direct imports, not what an npm package can access. Already loaded modules are not revoked. Raw built-ins can create processes and streams that Po does not automatically stop or close. Some Node object operations may not work across the code-mode bridge.

## Shell commands

`shell.bash({ command, timeoutMs? })` requires active Bash access. In a main session with Runner, omit the deadline to use direct Bash's background threshold. Completed commands return combined output in stdout, empty stderr and an exit code. Promoted commands return runnerId, logPath and null exitCode. Use runner.logs and runner.stop with that ID.

Explicit deadlines, child calls and hosts without Runner use separate foreground streams (10 seconds by default, 120 seconds maximum). Streams are capped at 32,768 characters. Cancellation stops foreground work, not promoted processes.

This checks tool availability, not standalone per-command approvals or hooks. Use direct Bash for interactive input or immediate background launches. See the [shell guide](src/prompts/codemode-how-to-shell/SKILL.md).

## Model transformations

`llm.complete({ prompt, input? })` returns text and the selected model. `llm.json({ prompt, input?, schema })` returns a locally validated value and the model. Calls are stateless, receive no conversation history, and count toward session usage.

The package's optional `llmModel: provider/id` setting supplies a default; a per-call model wins, otherwise the active session model is used. Each exec allows eight calls, two concurrent calls, and 64 KiB input per call. Output defaults to 1,024 tokens with a 4,096 maximum. There are no retries. See the [LLM guide](src/prompts/codemode-how-to-llm/SKILL.md).

## Host integration

The root exports `createCodemodeRegistry` and `createCodemodeTools`. The native server entry is `@agimon-ai/po-codemode/extensions/server`. The package publishes its guides through `llms.txt` and named resource routes.

For extension layout and lifecycle rules, see [Po architecture](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions), rather than maintaining a second copy here.

## Development

Run this package's `build`, `typecheck`, `test`, and `lint` scripts from its directory.

Managed hosts keep code mode available under pressure, including for recovery operations. Standalone hosts without system measurements retain the defaults of 8 runs per session and 128 per host.

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
