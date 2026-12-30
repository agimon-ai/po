---
name: codemode-how-to-lint
description: "Check code against the repository's architecture rules: read the patterns that apply to a file, run preflight or full reviews, and see which edits still await review. Use before editing governed files, after changing files through bash or exec, or when asked to lint or review architecture."
---

# Use lint

Call `discover({ namespace: 'lint' })` for current signatures, then use `exec`.

```ts
return await lint.patterns({ files: ['src/services/example/index.ts'] });
```

- Before a change, read the applicable patterns. Native `read` results also receive hints once per file per session.
- Before creating a file, call `lint.patterns({ files: [path] })` for the path it will have; a missing file gets the rules of its nearest existing folder. Then ask `scaffold.list({ path })` for a template that creates it. `check` still needs the file to exist.
- For deterministic checks, call `lint.check({ files, mode: 'preflight' })`. Use `mode: 'rules'` to inspect applicable rules without an LLM call.
- Use `mode: 'full'` for an explicit architectural review. It runs a silent inline reviewer through Team delegation.
- Related: create new files from templates with `@skill:codemode-how-to-scaffold` so they start compliant, and diagnose a failing check with `@skill:codemode-how-to-logsink`. Scaffold results written with `destination: 'artifact'` are outside the checkout and never queued.
- Successful native and code-mode edits and writes, canonical filesystem destinations, and tracked named shell outputs queue review for this session. Workspace scans alone cannot identify the writer. Use an explicit full check for unnamed script outputs. Leaving a service boundary starts its batch; settle drains remaining versions. Plan mode pauses code review, including explicit model checks.
- Only unseen errors trigger automatic follow-ups. The next main-agent tool result shows new findings once, with up to 10 warnings per call. Extra warnings wait for later calls and remain selectable in Review. `check()` and `reviewPending()` return up to 10 warnings. Checking a file does not add it to this session’s list of edits.
- A finding with `anchor` (such as `12#abc`) was matched against the reviewed content. Use it with `read`/`edit` anchors; a finding with only `line` is approximate.
- Use `lint.status()` to distinguish pending, reviewing, reviewed, and failed work, and `lint.reviewPending()` to drain pending work deliberately. `reviewer: 'unavailable'` means no Team layer is bound: only rules and preflight run, nothing is queued, and `reviewPending()` refuses.
- Without file-edit tracking, Bash and `exec` mutations are not tracked; ignored files and writes outside a repository never are. Call `check({ files, mode: 'full' })` explicitly after those changes.
- After changing rules any way other than a native `edit`/`write` of `po-lint.config.yaml` (a rig, a config written by script, a rebuilt rule plugin), call `lint.reload()`. It applies at once, not queued, and returns `status()`: reviewed files whose rules changed go back to pending. Rebuild a plugin first; reload reads its built output. An ESM-only plugin's own imports stay cached until the server restarts.
- The workspace root config's `reviews` rules apply to operations explicitly sent to `po/lint-review` by plugins or their operation hooks. Inline review rules are also supported. A rule's severity is `error` (block), `warn` (note) or `human` (the person approves flagged content). The legacy `forms` shorthand is ignored, and po-browse has no built-in form review. The `help-how-to-lint` guide covers writing review rules.

## Code review settings

Code review defaults to on. In Reviews settings, Automatic uses the existing model selection and fallback policy. Selecting up to three models runs each separately and uses tokens for each. Identical findings list the contributing model IDs in optional `reviewers`. Check `degradedReason` and `failedFiles` for incomplete coverage. Successful answers can be reused when retrying missing reviewers.

With Code review off, `status().reviewer` is `disabled`, pending review does not run, and full checks still run deterministic rules without claiming model coverage. This setting does not disable extension approval checks or operation reviews.

## Failure and scope

Pass explicit workspace-relative files, never another workspace's paths. Review covers only this session's workspace: `check` lists files outside it, including symlinks that resolve outside, in `skipped` with a reason instead of reviewing them, and the edit hooks ignore them. Read `skipped` before you report coverage. The namespace is bound to this session and honors its cancellation signal. Node only in v1; the edge build is explicitly unsupported.

A degraded result, timeout, malformed response, unavailable review agent, thrown rule, or unsupported validator is not a clean review. Read the reason and report the gap. Do not retry automatically in a loop or claim success from an empty violations array alone.

Rule configuration comes from `po-lint.config.yaml`. For full reviews, check directory `llm.providers`, the lint preset's `reviewModel`, then `config.yaml` `review` and `subagents` models and fallbacks, in that order. Nested provider lists replace inherited lists; `[]` skips that tier. `tool` only disambiguates model names. No reviewer CLI or MCP server is spawned. See `@skill:help-how-to-lint` for matching and timeout limits. Config ignore patterns apply, but Git ignore parity is not included. Existing synchronous Node rule plugins execute in-process and must be trusted.

If `no-direct-node-builtins` flags Po runtime code, use Effect DI instead of importing Node built-ins. Get paths with `yield* Path.Path` and filesystem access through `PO_FS_CONTRACT`. Pass those services to helpers.

<!-- po-assistant-terminology: ignore - names the word the rule rejects -->

If `po-assistant-terminology` warns, call Po sessions and agents "assistant" ("trusted assistant" for autonomous-session authority) in string literals, JSX text, prompts, `llms.txt`, README, the package description and locale values. The package's `package.json` check covers its Markdown and locales. Keep a legacy wire or storage value, or an external term such as anti-bot detection, with a `po-assistant-terminology: ignore - <reason>` comment on the same or previous line. Files that cannot carry a comment go in the shrink-only `assistantTerminologyAllowlist.json` in `@agimon-ai/vibe-lint-plugin-po-extension`.
