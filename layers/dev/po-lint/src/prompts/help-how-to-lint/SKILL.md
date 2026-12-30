---
name: help-how-to-lint
description: Configure and maintain Po's coding-layer po-lint runtime, review model, concurrency, durable review state, and rule plugins.
---

# Maintain po-lint

`@agimon-ai/po-lint` is the optional `coding` layer's in-process runtime. The published `@agimon-ai/vibe-lint` CLI remains the repository's development tool and Claude hook implementation. Do not replace those commands with this package.

## Code review settings

Code review defaults to on. In Reviews settings, Automatic uses the existing model selection and fallback policy. Selecting up to three models runs each separately and uses tokens for each. Identical findings list the contributing model IDs in optional `reviewers`. Check `degradedReason` and `failedFiles` for incomplete coverage. Successful answers can be reused when retrying missing reviewers.

With Code review off, `status().reviewer` is `disabled`, pending review does not run, and full checks still run deterministic rules without claiming model coverage. This setting does not disable extension approval checks or operation reviews.

## Configuration

Set package configuration in the selected presets.yaml layer:

```yaml
layers:
  coding:
    packages:
      - name: '@agimon-ai/po-lint'
        config:
          reviewConcurrency: 3
          # reviewTimeoutMs: 120000
          # reviewModel: provider/model # or a list, tried in order
          # reviewFallback: any # any allows catalog fallback for operation reviews
          # globalReviewConcurrency: 4
```

Select `coding` in the desired preset's `layers`. No user or home modes are modified automatically. Package configuration is loaded once from the session configuration snapshot. Rule and pattern configuration stays in `po-lint.config.yaml`.

In Help mode, change rule files under `.po/lint/**` through `selfImprove.propose({ target: 'lint-rules', path, content, gap, rationale, verification })` and review rule files under `.po/review/**` with `target: 'review-rules'`, instead of hand-editing. The owner approves the diff card; undo with `selfImprove.rollback`.

LLM review runs through the Team layer's `po/delegation` service as a silent inline-agent run: the reviewer prompt ships in this package, so no named agent, plugin, or domain has to exist. Its completion never reaches the main agent. Without the Team layer, review stays at rules and preflight, files are not queued, and `status().reviewer` is `unavailable`. A global concurrency cap is optional; the smallest declared cap wins across workspaces.

## Choosing a reviewer

Delegated lint and direct operation reviews share `po/review-config`. Check these sources in order:

1. `llm.providers` for the target directory, in list order. Entries need a nonblank `model`. Use `model: openai-codex/gpt-6-luna:medium`, or specify `provider: openai-codex` alongside `model: gpt-6-luna:medium`. You can also use `model: gpt-6-luna` with separate `provider: openai-codex` and `thinking: medium` fields.
2. Every `reviewModel` entry on `@agimon-ai/po-lint` in `presets.yaml`.
3. Root `review:` in `config.yaml`: `model` with `thinking`, then `fallbackModels`. The legacy `@agimon-ai/po-review` preset fills omitted fields.
4. `subagents.model` with `subagents.thinking`, then `subagents.fallbackModels` in `config.yaml`. If none qualifies, delegated lint uses Team's normal fallback.

For provider lists, read home, workspace root, workspace private, then nested directories toward the target. Stop upward discovery at `root: true` or the workspace root. Within a scope, `po-review.config.yaml` takes precedence over `po-lint.config.yaml`, then `vibe-lint.config.yaml`. Omit `llm.providers` to inherit, supply a list to replace it, or use `llm.providers: []` to start at tier 2.

Match authenticated models by literal `provider/id` or bare ID first, then normalize case, separators and dates. Only if that fails, interpret a recognized thinking suffix (`:medium`, or `-medium` for provider entries). Unknown suffixes like `:free` stay literal. A provider prefix is binding. `tool` only breaks ties between providers for a bare name; it never runs a CLI. Skip unavailable or still ambiguous matches.

Timeout order in milliseconds: selected provider `timeout`, explicit lint `reviewTimeoutMs`, `review.timeoutMs`, legacy review preset `reviewTimeoutMs`, then the consumer default. Lint defaults to 120,000 and clamps to 100..600,000. Operation review defaults to 45,000 and clamps to 1,000..120,000. A provider timeout of 180,000 therefore gives lint three minutes but operation review only two.

## Operation review (`po/lint-review`)

po-review publishes the optional `po/lint-review` session service (a compatibility alias of `po/review`) (`PoLintReviewService` in `@agimon-ai/po-core/lintReview`). Any plugin reviews an operation with `lint.review({ subject, phase, facts, content }, signal)`; operation hooks receive the service as `event.lint`. Without po-review the service is absent and nothing is reviewed.

Rules live in `reviews` in the workspace root `po-lint.config.yaml` (or `vibe-lint.config.yaml`). Home and private config merge in; a `reviews` block in a package-level config is ignored. The legacy `forms` shorthand is unsupported and stripped when loading config, without disabling other lint rules. po-browse has no built-in form review; a plugin must explicitly call the service from its operation hook.

```yaml
reviews:
  release-notes:
    severity: error # error blocks the operation, warn lets it through with a note, human asks the person
    match:
      subject: email.send # the domain the calling plugin names
      facts: # optional; every key given must be present and match one of its case-insensitive globs
        to: '*@example.com'
    before: Never names a customer. # checked before the operation
    after: Has no broken links. # checked against the rendered result
    unavailable: block # error rules only: refuse when the reviewer cannot run
    model: provider/model # optional; tried before shared defaults
  inherited-rule: off # removes a rule an earlier config defined
```

- A later config replaces a rule with the same id as a whole; `off` removes it. A rule needs `before`, `after` or both.
- Each review is a bounded tool-calling completion, not a Team delegation. The reviewer may call `web_search` and `web_open` (when web search is available) and `read_doc` (workspace files through `po/fs`, never secret files) to check a fact a rule depends on. It gets at most 4 rounds and 8 tool calls within one overall deadline.
- Model order: the request's model, the rule's `model`, the four shared tiers, the session's model, then (with `reviewFallback: any`) any other available model. At most 3 models are tried. Images need a model with image input.
- Severity comes from the config, never from the model; findings that name an unknown rule are dropped.
- `human` asks the person only when the reviewer flags the content. A human rule needs `before` and cannot have `after`. The calling plugin's hook asks through po-approval; nothing runs while they decide. Approve grants that exact operation once (same owner, operation and pinned content); the agent repeats the same call to use it, and the grant lapses if Po restarts. An approval never overrides an error rule. Only the main agent can ask: a subagent, a background script, or a session without po-approval gets the flagged operation refused.
- When the review cannot run (no model, a timeout, malformed output), each rule decides. A `human` rule asks the person, saying the reviewer was unavailable. An `error` rule with `unavailable: block` refuses. Others fail open with an `unavailable` note.
- Only a rule whose subject and facts match can block. Requests that match no rule return `not-applicable`. While po-lint restarts it keeps reviewing with the last rules it loaded.
- Review is a guide for the agent, not a security boundary. Only operations explicitly sent by a calling plugin are reviewed.

## State and troubleshooting

Use `lint.status()` before triggering another review. Pending files are batched by service boundary; settle drains only leftovers. Re-edits invalidate old generations. Failed or degraded results are not acknowledged as reviewed. Findings are deduplicated, and automatic follow-ups are capped to prevent loops. Only unseen errors trigger automatic follow-ups. The next main-agent tool result shows new findings once, with up to 10 warnings per call. Extra warnings wait for later calls and remain selectable in Review. `check()` and `reviewPending()` return up to 10 warnings. Checking a file does not add it to this session’s list of edits. The reviewer receives hashline-tagged files and each returned anchor is verified against the reviewed content before it is kept.

Review checkpoints live in one file per session, `<agent dir>/po-lint/sessions/<session id>.json`, overwritten in place and kept out of the transcript. Restore rehashes files and re-queues interrupted or changed content. Do not migrate upstream disk review queues or delete session evidence to recover a failure.

Each review runs as an internal child lane with `context: 'fresh'`: it never inherits the parent conversation, and its prompt carries the rules and the hashline-tagged files.

Po Home's Review dock card and findings sheet read the `lint_review` channel, which the session republishes after every review state change. A card stuck at "Waiting for this session's first review" means no frame arrived: check that the session runtime started and that the host has a direct event bus. Sheet requests (`POST /requests` on the session's `lint` API) answer 409 when the picked findings are no longer current, so a re-review between opening and sending is expected, not a fault. Follow-ups and requests are custom messages (`po-lint/review`, `po-lint/request`) with a `details.notice`, so the transcript shows a notice rather than a person's turn.

Node v1 loads existing `vibe-lint-plugin-*` packages unchanged from config and rig resolution directories. These are trusted executable code. A thrown rule becomes a named diagnostic, not a silent pass. Core `envSchema` external validation is unsupported. Edge installs no automatic hooks and reports unavailable.

<!-- po-assistant-terminology: ignore - names the word the rule rejects -->

`po-assistant-terminology` (from `po-extension/recommended`, warn during the migration) rejects "bot" wording for Po sessions and agents. Prefer an inline `po-assistant-terminology: ignore - <reason>` comment for a kept legacy id. `assistantTerminologyAllowlist.json` only shrinks: add a repository-relative path only for a file that cannot carry a comment, such as a locale JSON. The rule reports an entry once its file is clean; remove it then.

Native edit/write mutations are tracked; Bash and exec mutations require an explicit `lint.check({ files, mode: 'full' })`. Config ignore patterns apply without Git subprocess-based ignore discovery.
