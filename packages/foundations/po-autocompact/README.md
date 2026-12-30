# @agimon-ai/po-autocompact

Staged checkpoint summarization and iterative context compaction for Po.

Part of the [Po distribution](https://www.npmjs.com/package/@agimon-ai/po).

Instead of waiting for one final summary near the context limit, Autocompact creates up to three
asynchronous checkpoints and combines each checkpoint with subsequent messages.

> **Alpha:** thresholds and compaction steering may change between releases.

## Requirements

- Node.js 24 or newer
- Po headless/server host
- Authentication for the model selected for summarization

## Install

Autocompact is a fixed foundation loaded once in every preset. No layer or separate install is required.
The native server plugin is `@agimon-ai/po-autocompact/extensions/server`.
This package does not provide a Pi extension or terminal UI.

## Verify

With telemetry enabled, let a session cross its first checkpoint threshold. Look for `po_autocompact.checkpoint_completed` in the session logs.

## Checkpoint ladder

Po uses the active model's live context limit when the bridge can attribute it to this
session and model. Otherwise it uses the registered window. For example, Antigravity
falls back to its model setting, global setting or 200,000 tokens, not a published maximum.

During Plan mode, only the main planner uses 50%, 75% and 90% of the capacity remaining
above the cycle baseline. Add the baseline back to get each token threshold. The native
reserve still applies. The first two checkpoints retain history, even if the summary
recommends compaction or the assistant goes idle. The third requires a complete summary before
cutting history. Manual compaction, settings switches and overflow protection are separate.

Ordinary caps and model overrides do not apply to this planning policy. They continue to
apply to subagents and resume for the main session on leaving Plan mode.

Outside main planning, the native owner uses thresholds around 50%, 75%, and 95% of the usable context window,
subject to token caps and the host's native-compaction clamp:

1. create an initial compact summary;
2. combine it with later messages and allow the model to decide whether compaction is ready;
3. combine again and force compaction on the final pass.

## Per-model token checkpoints

Ratios scale with the window, which is usually what you want. On a very large window they can
also mean the first checkpoint waits far longer than you would like: half of a one-million-token
window is 500,000 tokens. `modes.autocompact.overrides` pins individual passes to an absolute
token count for the models you name, and leaves every other model on the ratio ladder.

```yaml
modes:
  autocompact:
    overrides:
      - model: 'claude-opus-4-[6-9]'
        tokens:
          pass1: 75000
          pass2: 150000
          pass3: 200000
```

- Entries are tried in file order and the first match wins. A model matching nothing behaves
  exactly as it does without this key.
- `model` is a glob supporting `*` and character classes such as `[6-9]`. A pattern containing
  `/` is matched against `provider/id`, anything else against the bare model id, because the
  wildcard does not cross the separator. Matching ignores case.
- The lower of the ratio and the token count wins, so an override can only bring a checkpoint
  forward, never push one past the native compaction boundary.
- Counts are compared against total context usage, not against growth since the last compaction.
- A count at or below the current cycle's baseline is ignored and the pass falls back to its
  ratio. Without that, a compaction landing above the count would satisfy the pass as soon as
  the next cycle opened and re-fire it every turn.
- A pass never fires before the one before it. A list that puts a later pass lower is raised to
  match, the same way a ratio below the previous pass is.
- A repository config replaces the global list whole rather than merging entry by entry.
- These keys are not on the Po Home settings page; edit `.po/config.yaml` directly.
  Checkpoints run asynchronously and are persisted as hidden session entries for later steering.

Settings switches pause at the next completed tool round or when the session becomes idle.
Compatible mode, domain and preset changes share one checkpoint after 150 ms without a new
change. The quiet period overlaps the wait for tools. Approved Plan transitions stay separate.
If active context is at most the estimated user input plus 30,000 tokens, Po applies the
validated switch without requesting a summary. This allowance does not change ordinary
compaction thresholds. Settings switches try the configured autocompact model or tier first, then the Small (`fast`) tier in order, then a cheaper model on the outgoing provider and endpoint, and finally the outgoing session model.
Planning defaults and proposed settings do not select the summarizer. If the summary fails,
Po keeps the outgoing settings.

For ordinary compaction, Po uses autocompact's configured model and thinking level, then planning subagent
configuration, then the active session model. Each checkpoint can make another provider request,
consume quota, and require credentials. Provider errors or missing authentication affect checkpoint
generation rather than granting a free local summary.

Outside settings switches, Antigravity sessions do not use Antigravity to summarize themselves. With autocompact enabled, overflow and threshold cuts use the same selected history as manual compaction. If the summary model is unavailable or fails, Po can start one fresh, tool-free child using `modes.planning.subagents.model` on another provider. Cancellation and oversized summary input do not start a child. If no safe summary is available, Po keeps the history intact.

Trusted assistant sessions can compact without starting another turn after 3 quiet minutes by default. Change **assistant idle delay (minutes)** in Autocompact settings (`modes.autocompact.assistantIdleMinutes`; the legacy `botIdleMinutes` key is still read, and saving from Settings removes it). The idle pass requires at least 40,000 context tokens and 20,000 tokens of growth above the post-compaction baseline. These are trigger thresholds, not a cap on the resulting context.

## Coordination state

Autocompact does not own `@agimon-ai/po-task` or `@agimon-ai/po-team` persistence. The
native owner reads registered context-contribution snapshots from those packages when available, while Task's
`tasks.json` and Team's run and intercom state remain owned by their respective packages. Missing
snapshot data is reported as unavailable and must not be inferred from an Autocompact summary.

## Public API

```ts
import { thresholdTokens } from '@agimon-ai/po-autocompact';
import type { AutocompactPass } from '@agimon-ai/po-autocompact';
```

The server host mounts the native server plugin and owns its lifecycle. `thresholdTokens` exposes
the threshold policy for hosts that need to preview or test checkpoint boundaries.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

## Recover notes and anchor messages

When code mode is available, use `discover({ namespace: 'autocompact' })` and the pinned [usage guide](./src/prompts/codemode-how-to-autocompact/SKILL.md). The read-only methods `status`, `list`, `read` and `anchors` use the active session branch, not artifact files, and work in Plan mode. Only the main agent outside Plan mode can `anchor` or `unanchor` a message. Anchors preserve references to up to eight eligible messages. Excerpts may be shortened or omitted to fit context. Newer user corrections take precedence.

## Recover tagged history

The portable `history` code-mode namespace (pinned guide: [codemode-how-to-history](./src/prompts/codemode-how-to-history/SKILL.md)) reads the active conversation for the main agent and unrestricted subagents. It is read-only and registered whether or not autocompact is enabled.

- `history.tags()` and `history.subagents()` read the write-maintained metadata index (`po.entry.metadata.index`), not the transcript. A cold index read is at most 19 SQLite rows (address, record, base and up to 16 deltas); a warm read is none.
- `history.search()` with tag, source or attribute filters fetches only the entries on the page (one primary-key row each for indexed IDs). Without metadata filters it scans raw records newest first and stops at `maxRawScan` (200 by default, at most 500) with `complete: false` and a `nextCursor`.
- `history.read()` and `history.around()` return line windows (`lineOffset`, `lineLimit`, `maxLineChars`, `maxChars`). Every response stays under 32,000 characters.

Subagent results are tagged when they are written: `team.start` wakes, `tasks.assign` wakes and transcript copies, `team.run` legs and intercom messages, plus Plan documents, reviews and evidence. Each finished run or leg has one canonical `subagent:result` entry.

After a compaction (checkpoint, manual, settings switch or Antigravity overflow, but not tool recovery), autocompact appends a bounded `<recoverable-tagged-history>` block (at most 12 items and 2,000 characters) naming the entry IDs of results the compaction removed. The block is stripped before a later compaction reuses the summary, and a failed digest read never blocks compaction.

Maintained by [Agimon](https://agimon.ai/about).

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
