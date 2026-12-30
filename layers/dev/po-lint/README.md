# @agimon-ai/po-lint

In-process architectural review for Po. Requires Node.js 24 or newer. No CLI, MCP server, direct tool, or reviewer subprocess is provided; Po Home shows review progress and findings.

## Enable

`po init` selects Lint in `default.packages` in `~/.po/presets.yaml`. To customize it, replace the existing `@agimon-ai/po-lint` string with a configured entry, keeping the other packages in the list:

```yaml
- name: '@agimon-ai/po-lint'
  config:
    reviewConcurrency: 3
    reviewTimeoutMs: 120000
    # reviewModel: provider/model
    # globalReviewConcurrency: 4
```

## Behavior

- Native `read` results receive applicable pattern hints once per file per session; new files receive them after `write`.
- Successful `edit` and `write` operations run deterministic checks and queue changed content.
- Moving to another service boundary reviews the previous batch in the background. `agent_settled` reviews only pending content versions, joining existing jobs.
- Each notification collects the latest edit per canonical path before dispatch. Reviews stay within one configuration, reviewer policy, model, timeout and configured boundary. Unmatched siblings may share a prompt without becoming a service boundary. Directory policy is resolved live per drain.
- Explicit checks accept up to 100 files. Background groups split at 256 files before core admission. Independent groups and prompts (at most 400,000 characters each) can overlap. Each active reviewer call holds a workspace permit and then a host permit, including while a provider is responding.
- A session shares identical in-flight prompts and reuses up to 200 validated results. Reload invalidates them. Failed, malformed and cancelled calls are not cached.
- Re-editing one file invalidates its findings, not its siblings'. If a prompt fails, successful prompts still count. Incomplete files remain retryable on the next review; they are not marked clean.
- Findings are deduplicated. Automatic review follow-ups carry errors only and are capped at three consecutive deliveries. They arrive as a custom message: the model reads the findings, the transcript shows a one-line notice such as `Code review · alpha · 2 errors sent to Po · 14 warnings for you`.
- Only unseen errors trigger automatic follow-ups. The next main-agent tool result shows new findings once, with up to 10 warnings per call. Extra warnings wait for later calls and remain selectable in Review. `check()` and `reviewPending()` return up to 10 warnings. Checking a file does not add it to this session’s list of edits.
- Review checkpoints live in `<agent dir>/po-lint/sessions/<session id>.json`, outside the transcript. Restore rehashes files and re-queues interrupted or changed content.
- Each review is an internal inline-agent child lane with a fresh history, never a fork of the parent conversation.

Workspace state and local review permits are shared; file ledgers and review runs are session-isolated. An optional global cap uses the smallest declared value across workspaces. LLM review runs as a silent Team delegation with an inline reviewer prompt owned by this package (no named agent or domain needed); Automatic follows the configured candidate and fallback policy. Reviews settings can select up to three strict reviewers. Each model uses tokens, and identical findings list all contributing models. Missing answers leave coverage incomplete. Turning Code review off skips model runs, not full-mode deterministic rules or preflight. Without the Team layer only rules and preflight run. Reviews can incur provider costs.

## Po Home

The `poWeb` and `poNative` extensions (`lint`) add:

- A **Review** card in the activity dock (`c r` on web): the boundary under review with its elapsed time, boundaries waiting for the agent to settle, this session's error and warning counts, and the last review time. The elapsed time tells a slow review from a busy agent.
- A **Review findings** sheet from the right edge. Warnings and errors are grouped by rule, each with the line its hashline anchor still names, or "This line changed since the review" when the anchor no longer matches. Warnings can be picked and sent with **Ask Po to fix N**; **Update rules instead** and **Edit rule** ask Po to adjust the rule config instead. Both arrive as the person's request, shown as a notice.
- Help guides describing architectural review and lint usage.

The session publishes its view on the `lint_review` channel; requests go to the session's `POST /requests` route (`kind: 'fix' | 'rules'`, finding `keys`), which validates them again.

## Code mode

Discover `lint` for the complete signatures, then call it from `exec`:

```ts
return await lint.check({ files: ['src/services/example/index.ts'], mode: 'preflight' });
```

Methods: `check({ files, mode })`, `patterns({ files })`, `reviewPending()`, and `status()`. `mode` is `rules` (inspect), `preflight` (deterministic checks), or `full` (model review too). Paths are workspace-bounded and calls are bound to the owning session. `patterns` also accepts a file that does not exist yet, using its nearest existing in-workspace folder; `check` needs the file. Scaffold results written to the artifact folder are not queued.

The package ships the pinned `codemode-how-to-lint` skill and the Help-gated `help-how-to-lint` skill, indexed in [llms.txt](llms.txt).

After changing rules outside native `edit` or `write`, rebuild any changed rule plugin and call `lint.reload()`. ESM-only plugins can keep their own imports cached until the server restarts.

## Rule compatibility and limits

Po uses `po-lint.config.yaml` for rules, presets, boundaries, patterns, and ignores, with home and private settings from `.po-lint/config.yaml`. Configuration is loaded through injected filesystem services and cached per root. Package controls load once per session configuration snapshot.

- Node v1 loads existing `vibe-lint-plugin-*` packages in-process, resolving from ordered config and rig directories. These plugins are trusted executable code, not a sandbox. Synchronous rule calls cannot be interrupted mid-call; throws become named diagnostics with duration.
- Edge is explicitly unsupported and installs no automatic review hooks.
- YAML `llm.providers` is ignored. No spawned reviewer is selected.
- Core `envSchema` external validation reports unsupported rather than spawning a process.
- Bash and `exec` changes are not tracked. After script-made changes, call `lint.check({ files, mode: 'full' })` explicitly.
- Config ignore patterns apply; subprocess-based Git ignore discovery is not included.
- Missing model access, malformed JSON, cancellation, and timeout are failures, never clean reviews. Do not automatically retry them in a loop.

Agents run architectural checks through the `lint` namespace.

## Development

```sh
pnpm exec nx run-many -p @agimon-ai/po-lint -t lint typecheck build test
pnpm --filter @agimon-ai/po-lint exec npm pack --dry-run
```

`generated/server.ts` is built from routed scoped roots and resources, never hand-edited. Public exports expose the core facade and service contracts, not the old CLI surface.

## Provenance

Adapted from `@agimon-ai/vibe-lint` (authored by Vuong Ngo). Original rule text and matching, merging, prompt, and evaluation algorithms remain recognizable, while filesystem access is injected and cache persistence, process-global state, disk queues, Inversify, MCP/CLI transports, and reviewer binaries are removed. Boundary scheduling is adapted to session-owned versioned state and native Po hooks.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
