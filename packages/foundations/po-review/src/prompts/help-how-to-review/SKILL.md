---
name: help-how-to-review
description: Configure review models and author data-only reviews YAML, escalateAfter thresholds, submitPolicy, evidencePolicy, live verifiers, and soft-injected po/review-guard hooks.
---

# Authoring Operation Reviews and Guardrails

`@agimon-ai/po-review` loads data-only `reviews:` rules from YAML without importing code-lint plugins or rigs.

## Config discovery and precedence

Scope order (later overrides earlier):

1. Home: `~/.vibe-lint/config.yaml`, `~/.po-lint/config.yaml`, `~/.po-review/config.yaml`
2. Workspace root: `vibe-lint.config.yaml`, `po-lint.config.yaml`, `po-review.config.yaml`
3. Workspace private: `.vibe-lint/config.yaml`, `.po-lint/config.yaml`, `.po-review/config.yaml`

Within each scope, `po-review` overrides `po-lint` overrides `vibe-lint`. Set a rule ID to `off` to disable a rule from a lower scope.

## Review models

Operation reviews use direct tool completion. The request's `model` comes first, then the active rule's `model`, then the same defaults as delegated lint:

1. `llm.providers` for the operation directory or session working directory. Nested configs inherit an omitted list, replace it with a new list or clear it with `[]`. This does not make nested `reviews:` rules active.
2. `@agimon-ai/po-lint` preset `reviewModel` entries in order.
3. Root `review:` in `config.yaml` (not the `reviews:` rule map). The legacy `@agimon-ai/po-review` preset fills missing fields.
4. `subagents.model` with `subagents.thinking`, then `subagents.fallbackModels`.

```yaml
review:
  model: provider/model-id
  thinking: medium
  fallbackModels: [provider/alternate:low]
  timeoutMs: 60000
  fallback: configured # any also allows other available models after the session model
```

Each section's primary model precedes its fallbacks. After the four configured sources, reviews default to the host `fast` model tier (and higher tiers; see `codemode-how-to-model-tiers`), then the session model, then the catalog only for `any`. At most three models are attempted. Use `provider/id` to pin a provider, or a tier name (`fast`, `standard` or `strong`) to expand that tier's resolved chain in place. Bare IDs must resolve unambiguously among authenticated models; `tool` is only a tie-breaker, never a command. Literal names win before interpreting `:medium` or, for `llm.providers` only, `-medium` as thinking levels.

In Settings > Reviews, each review feature configures its reviewer model as a tier (`fast`, `standard` or `strong`), a custom `provider/model-id`, or Automatic when unset. An existing `review.features.<id>.fallbackModels` entry in config is still honoured at runtime (including tier names) even though Settings no longer shows a fallback picker.

One deadline covers all attempts. The selected provider's `timeout` wins over the lint preset's `reviewTimeoutMs`, then `review.timeoutMs`, then the legacy review preset's `reviewTimeoutMs`. Operation review defaults to 45 seconds and clamps to 1..120 seconds, even when lint can use up to 600 seconds.

## Rule fields

A configured rule can set `tools` (default: [web_search, web_open, read_doc]) and `maxToolCalls` (1..64, default 8). Explicit lists intersect and the smallest explicit budget wins across matching rules. An empty list disables reads. Caller tools: none still wins. The optional `bash` tool searches workspace Markdown for a literal topic; `browser` reads only the reviewed pageId. Neither can modify the draft. Set `openLinkedSources: [https://example.org/blog/]` to prefetch plain HTTPS article paths with web_open before judging. Use only public prefixes; each read counts against the shared budget.

If a configured prefetch returns an internal error as text or no content, a host with public address pinning can read that exact HTTPS article once without cookies or redirects. This is part of the same evidence call. Model-supplied URLs never trigger a direct fetch. Failed reads are not findings. Review continues with other allowed evidence; rules that require proof still apply. Check `review.web_read` for the provider failure category, recovery outcome and HTTP status when available. URLs, draft text and response bodies are not logged.

```yaml
reviews:
  email-tone:
    match:
      subject: email.send
      facts:
        recipient: '*@external.com'
    severity: error # error | warn | human
    escalateAfter: 2 # optional integer 1..10 on severity: error only
    unavailable: block # optional on severity: error only
    before: Keep external emails concise and polite.
    after: Confirm the rendered message has no broken formatting.
```

- Hard `error` rules (without `escalateAfter`) and `unavailable: block` rules always block and cannot be overridden by human escalation.
- Rules with `escalateAfter` escalate the exact draft to a human approval after the configured number of consecutive rejections.

## Using `po/review-guard` in hooks

Resolve it at use time with `scope.resolve(PO_REVIEW_GUARD_CONTRACT)` (`PO_REVIEW_GUARD_CONTRACT` from `@agimon-ai/po-core/reviewGuard`, `scope` from `yield* PO_SERVER_SCOPE_CONTRACT`) in your session root or operation hooks:

- Call `guard.before(...)` with `owner`, `event`, `subject`, `target` (stable `key` + `pinnedFields`), `facts`, `content`, optional `kind` (`'draft' | 'edit' | 'submit' | 'effect'`), `evidencePolicy` (`'required' | 'optional'`), `submitPolicy` (`'separate-submit-approval' | 'trust-approved-draft'`), and domain-owned `verifyLive`.
- Call `guard.after(...)` in `operation_after` to record pending approvals and run rendered `after` checks.
