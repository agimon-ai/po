---
name: how-to-codemode
description: 'Use exec for loops, chained calls and long workflows across namespaces. Before rebuilding a repeated procedure, search saved scripts with discover and verify before import. Describe purpose, inputs and effects in a leading doc comment.'
relations:
  - kind: references
    skill: help-how-to-tool
---

# Use code mode

Code mode gives you three foreground tools, plus background execution on Node hosts.

- `discover`: with no arguments, lists the namespaces this session has (for example `browser`) and their members, plus reusable scripts from the active domains, the selected profile's own scripts, and this session's saved scripts (capped, newest first). `discover({ namespace })` shows TypeScript declarations. `discover({ query })` searches members and scripts, showing all overloads and referenced types for each member hit. For an omitted member, use its exact path, for example `discover({ query: 'files.read' })`. Long omission lists show a count of remaining matches. If even an exact contract exceeds the budget, check the namespace guide or declaration source instead of repeating the query.
- `exec`: runs a TypeScript async function body. Namespaces are in scope as globals. `return` a value, use `console.log` for notes, `image(data, mimeType)` to send back a screenshot, and `sleep(ms)` to wait.
- `run_script`: reruns a saved `.ts` file, such as a failed `exec` you fixed. `run_script({ path, args?, timeoutMs?, background? })` takes the absolute path `exec` reported or a specifier such as `session:exec-3`, binds `args` as a global, and runs like `exec`.
- Read the return type before relying on a result. `Promise<string>` is text, not an object. A doc such as `JSON text: Browser.ExpectResult` means `JSON.parse(text) as Browser.ExpectResult`, and its fields tell you what a success looks like (for example `success` only says the check ran, `passed` is the outcome). A failed call rejects with the tool's message. An MCP tool that declares an output schema returns it typed in `structuredContent`.

```ts
// exec({ code })
const snapshot = await browser.snapshot({ search: 'Sign in' });
console.log(snapshot);
return 'done';
```

## Saved scripts and chaining

Start reusable bodies with a first paragraph like `/** Total report rows in args.rows. Returns a number; no writes. */` so discovery shows purpose, inputs and effects instead of code fragments.

Before rebuilding a repeated procedure, search with `discover({ query })`. Skip this lookup for unrelated one-offs. A hit is not proof of success. Inspect the exact resolved source and prior result through permitted views. Check for pending overrides (`memory.listScripts()` gives status and revision, not source), changed inputs, side effects, previous partial work and current authority. Never import to inspect. If unsafe, unverifiable or unsupported, skip replay and use permitted primitives only where safe. Restricted children must not work around missing tools or approvals.

Every `exec` body is saved, even when it fails, as `<session temp folder>/codemode/exec-<n>.ts`. The result ends with `Saved as session:exec-<n> (<absolute path>)`, and `details.script` carries the same specifier and path. When a run fails, fix that file with `files.edit` (allowed in Plan mode, since it lives in the session temporary folder) and call `run_script({ path })` instead of resending the whole body. A rerun reuses the file; it does not save a new `exec-<n+1>.ts`. A syntax error names the file and the `run_script` call to make. `run_script` is local only: remote MCP and restricted children keep inline `exec`.

A saved script becomes an async function of one parameter, `args`, when you import it; its `return` is the call's result. `.default` is the same function.

```ts
// exec({ code })
const titles = await import('session:exec-3');
return await titles({ url: 'https://example.com' });
```

Specifiers: an absolute path; `./name` or `name.ts`, relative to the session `codemode/` folder; `session:<name>`; `<domain>/<name>` for an active domain's script; or `profile/<name>` for one the selected profile kept. Use `await import(...)`; a static `import ... from` statement is a compile error. Imported code shares the run's deadline and namespaces, and its errors name the imported file and line. The edge host cannot import. Remote MCP callers cannot list or import profile scripts.

## Files (Node only)

`await import('node:fs')`, `node:fs/promises` and `node:path` keep the session mappings where available. Their bare names work too. Intercepted `node:fs` and `node:fs/promises` follow Node 24 semantics for their supported subset (`PathLike` strings, `file:` URLs and `Uint8Array`, encodings, `stat` vs `lstat`, `readdir` `withFileTypes`/`recursive`, `mkdir`, `rm`, `unlink`, `copyFile` with `constants.COPYFILE_EXCL`, `access` with `constants`, and Node error codes); unsupported semantic options fail explicitly before mutation. Prefer `node:fs/promises` over callback or promise-style calls on `node:fs`. Intercepted `node:path` resolves relative paths (`path.resolve`, `path.relative`) against the session cwd rather than the server process cwd. `structuredClone(value, options)` forwards serialization options when supported. Other built-ins, such as `await import('node:crypto')`, require an explicit `node:` prefix, a Node host and `bash` on the applied session tool surface. They are refused for remote MCP callers or when the package config's `deniedImports` matches the name or a parent module. `shell.bash` also needs active `bash`.

This is not OS isolation. Stopping `exec` does not automatically stop processes or close streams opened through a built-in. Clean them up in `finally`. Callback exceptions are reported as diagnostics rather than propagated to Node callers. Some Buffer and typed-array operations may not work across the bridge.

## npm packages (Node only)

```ts
const { default: isNumber } = await import('npm:is-number@7');
return isNumber(42);
```

Packages auto-install through upm on first use with no approval prompt. Every session uses the hub's single install project, `<PO_HOME>/runtime`, and its shared store. One selector per package name is allowed: a conflicting version or a Po-managed dependency is refused rather than replaced. Imports serialize with `po sync`; if sync removes an import, the next import restores it from the store. Registry names, scoped names, versions, ranges, tags and package subpaths are supported. URLs, git, file dependencies, aliases and traversal are rejected. Use a larger `timeoutMs` for the first install. The shared store follows the existing two-day release-age policy; exact or locked versions bypass it. Lifecycle scripts are skipped.

npm modules retain their real namespace exports, including `.default`. Constructors work with `new`; subclassing and `instanceof` are unsupported. Package code has full Node authority, even though `require`, `process` and `fetch` are absent from script globals. It is not a security boundary: synchronous package code cannot be preempted and opened resources are not automatically closed. Cancellation cannot stop an upm install, but prevents importing its result. Edge hosts do not support imports.

For model transformations inside scripts, discover `llm` and load `codemode-how-to-llm`.

## Background execution

- `exec` waits for up to 30 seconds for a result. If it is still running, it returns `{ id }` and the same script continues under its original deadline and approval rules. This only applies to the main agent on hosts that deliver completion messages. Other calls keep waiting in the foreground.
- Use `exec({ code, background: true, timeoutMs? })` to get `{ id }` immediately and run under unattended approval rules. `background` is main-agent-only; a subagent's call is refused and nothing runs.
- After either form returns a job ID, end the turn rather than polling. One `po-codemode-finished` message contains the bounded result after namespace and child cleanup. Images and recorded calls are in its result details.
- `exec_cancel({ id, reason? })` stops an owned job; its terminal message follows cleanup.
- The job survives the launching tool's signal, but stops on deadline, explicit cancellation or session close (disposal is bounded). Stopping a generation does not cancel jobs. The workflow step stays open through child cleanup and completion-message admission.
- Background scripts are in memory, not resumable. After restart, retry from prepared artifacts; their awaited children are interrupted, not resumed.
- `background: true` and `exec_cancel` are main-agent-only, and a subagent's `exec` never detaches. `team.run` children also lack `exec` and `discover`.
- Catch errors **inside callbacks** passed to imported packages and return explicit failure objects. The membrane logs callback throws/rejections and returns `undefined`, so throwing is not a reliable workflow failure channel. Check child statuses and artifact results rather than trusting only the workflow engine's success flag.
- Mastra `npm:@mastra/core@1.78.0/workflows` with `npm:zod@3.25.76` passed the compatibility spike. Use `await workflow.createRun()`, then `run.start(...)`. Bound live children with `.foreach(step, { concurrency: 3 })`, awaiting each `team.run` and each sequential phase.

## Promote a script

Only on explicit request may the main agent call `memory.saveScript({ name, from: 'session:exec-<n>' })` for the selected persona. This immediately creates a session-only pending copy without a card. Replace only the current pending revision with `expectedRevision`; stop on drift. Owner promotion is separate (see `codemode-how-to-memory`). For authorized domain sharing, use `plugins/<domain>/codemode/<name>.ts`; sessions with that domain active can discover and call `<domain>/<name>`.

## Rules

- Keep each `exec` call to one logical step, then look at the result before the next.
- Console output is returned at completion, not streamed. Long output shows its beginning and end (up to 10,000 characters for the preview). When session storage is available, the result or background completion message gives the full `.log` file path. Read it in slices when debugging.
- Both tools default to 30 minutes and accept an explicit `timeoutMs` of up to 2 hours. Backgrounding does not extend the deadline or make CPU-heavy code safe. Node still limits uninterrupted script execution, and native npm code is not preemptible.
- For an exec-owned deadline, split the work or raise `timeoutMs` for long asynchronous work. A namespace or dependency can also throw `TimeoutError`; raising the exec deadline will not fix its timeout.
- Objects you get from a namespace are live. Listeners you add and the objects themselves stop working when the run ends; keep state in the namespace, not in script variables.
- `exec` runs inside the Po server with full trust, like `bash`. Do not use it to bypass a blocked tool.
- A member can throw `ApprovalPendingError` when the person must decide. The exec result lists the request and says what to do. Static member approvals replay the saved call automatically. Hook approvals instead require repeating the exact call once **after** approval. Do not retry while the request is pending. Take back a request you no longer need with `approval_withdraw`.
- `exec` reports policy refusals even if the script catches them. A before block means nothing ran; a failed after review means the effect remains. Correct the reported issue without blindly repeating the call.
- If a failure repeats, change approach: reread the error and the owning guide, try a different method, or ask the person with `feedback.ask` (with a `blocker`) or `approval.escalate`.
- There is no `eval`, `Function`, `setTimeout`, `fetch`, `require` or `process` inside a script.
- Ordinary subagents may have `exec`, subject to their restrictions. Awaited `team.run` children do not. Managed hosts keep code mode available under resource pressure. Namespaces are shared, so a run sees the pages and tasks another agent made.
