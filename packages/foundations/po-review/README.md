# @agimon-ai/po-review

Human-language operation review rules, guardrails, and pre-check for Po

## Requirements and selection

Requires Node.js 24 or newer. Optional Pi peer compatibility is declared in [package.json](package.json).

`@agimon-ai/po-review` is a fixed foundation package loaded automatically by Po. The package's `poServer` metadata identifies its native server entry.

## Reviews settings

Po Home lists the reviews contributed by installed packages under **Settings > Reviews**. Goal evidence review defaults to off. Code review defaults to Automatic and runs when the coding layer and Team are available. Selecting up to three Code reviewers runs them independently and costs tokens for each. Turning off model review does not turn off deterministic checks or independent mandatory policies.

Changes save immediately on this computer. Workspaces inherit each field separately. A host must explicitly admit workspace overrides before they can be edited or applied. Repository YAML alone does not provide that authority. An empty model list selects Automatic; removing an override restores inheritance. Reload after a save conflict rather than overwriting another editor's changes.

To contribute a card, follow `PO_REVIEW_SETTINGS_REGISTRY_CONTRACT` from `@agimon-ai/po-review/reviewSettings` in the host scope. Register a plain descriptor with a unique ID and return the registration disposer from the follower. The package that contributes the review owns its execution policy. No dashboard code is required.

## Use

Run the registered command in a Po session:

```text
/po-review
```

Show active operation review rules

The generated implementation posts that description as an informational notification. Its behavior is defined in the routed command and `src/services/extensionService`.

## Review card, Review tab and reviewers

po-review owns the one Review card in the session activity dock and the Review tab behind it (heading, `c r`, or a review notice). Reviewers run on their own; Po asks the person only when the same findings survive repeated automatic rounds, or when automatic follow-ups across all reviewers reach the runaway cap (6 per person turn).

A reviewer plugs in through `PO_REVIEW_ACTIVITY_CONTRACT` from `@agimon-ai/po-core/review` (session scope):

- `register({ id, label, escalateAfter, snapshot, subscribe, act? })` adds a dot to the card and a filter to the tab. `escalateAfter` is the number of delivered rounds a finding may survive before the person is asked, or `'never'` for advisory reviewers.
- `beginRound(reviewerId, fingerprints)` reserves one automatic round and answers which fingerprints to deliver and which just escalated; finish it with `delivered(roundId)` or `released(roundId)`. Missing fingerprints count as handled.
- `openEscalation` and `resolve` serve reviewers that own their decision, such as goal closure in Approval (`externalDecision`, counted and notified once there).

The round ledger lives at `<agent dir>/po-review/rounds/<session>.json`. Escalations publish per-source asks on the session summary (`pendingAsks.review`) and one attention notice per batch with `ref.kind: 'review'`. A plain person message resets only the runaway cap; guidance, accept and change the rule clear an escalation. Reviewer detail views fill the `review.detail` data slot (`{ version: 1, reviewerId, component }`).

Built-in reviewers: code (`@agimon-ai/po-lint`, 3 rounds), goal (`@agimon-ai/po-goal`, 2 rounds), story (`@agimon-ai/po-style-system`, never asks).

## Goal claim review

Goal submits the objective, claim, evidence and any applicable blocker. Only a trusted review request bound to the current session enables read-only history tools. Neither a prompt nor a caller-supplied session ID grants access. The reviewer can search messages, page through context and inspect original tool calls with their results and recorded exit status, including records before compaction and text beyond an excerpt.

Instructions and approved plans define the task. Before approving, the reviewer must inspect execution evidence for the current objective revision and check for later contradictions. Resuming requires fresh evidence after the blocker. If history is inaccessible or proof is insufficient, the reviewer must explain the gap instead of approving.

History review redacts secrets before search and display, excludes private reasoning and attachments, and disables external tools. Reads, output, time and retries are bounded.

## Help and authoring

The package publishes `src/prompts/help-how-to-review/SKILL.md` through a named resource route and `llms.txt`. Keep additional guides package-owned and in the publish allowlist; do not export Markdown or copy it into `dist`.

The build generates host entries from named `src/extensions` routes. For extension layout, scoped services and lifecycle obligations, follow [Po architecture](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions).

## Development

Run the package's `build`, `typecheck`, `test`, and `lint` scripts from this directory. Use `npm pack --dry-run` to inspect published contents before release.

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
