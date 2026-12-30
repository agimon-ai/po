---
name: help-how-to-autocompact
description: 'Use @agimon-ai/po-autocompact: choose the summary model and thinking level, check fallback, and tune session token thresholds.'
---

# Choose the model that summarizes context

Autocompact runs in every preset. Configure it through settings, not a preset package list.

Open **Settings > Autocompact** and select the host or workspace. Check both the host `~/.po/config.yaml` and repository `.po/config.yaml` before editing. Repository values win per key, including individual `thresholds` passes. A repository `overrides` list replaces the entire host list.

The summarization model is a Model choice. Set `modes.autocompact.model` to a tier name (`fast`, `standard` or `strong`) to follow the host's Model tiers, with the tier's thinking unless `thinking` is set. Or pin an exact available `provider/model-id`, not a display name; it is tried first and the Fast tier chain covers it when it fails. Unset uses the Fast tier, then higher tiers, then the session model. For example, if this model is available:

```yaml
modes:
  autocompact:
    model: openai/gpt-5
    thinking: low
```

- A switch waits for the current tool round, not the whole run. Compatible mode, domain and preset changes within 150 ms share a checkpoint. A switch skips the summary if the active context is no more than estimated user input plus 30,000 tokens. This is independent of ordinary thresholds.
- Settings switches try the configured autocompact model or tier first, then the Small (`fast`) tier in order, then a cheaper model on the outgoing provider and endpoint, and finally the outgoing session model. A provider failure on the final model receives one retry. Cancellation and oversized serialized input stop immediately. If compaction fails, retry from the card, keep current settings, or switch without compacting when the conversation safely fits. Planning defaults and proposed settings do not select the summarizer.
- If neither `model` nor `thinking` is set, Po uses `modes.planning.subagents`. Setting only `thinking` selects the session model rather than inheriting the planning model.
- Explicit `thinking` wins over a model suffix such as `:high`, then the session thinking level applies. A suffix only applies to its own model.
- If the chosen model is unavailable, Po uses the available session model. If a different selected model fails, Po can try the session model once, except on cancellation or oversized summary input.
- Antigravity sessions do not use Antigravity to summarize themselves. With autocompact enabled, overflow and threshold cuts use the same selected history as manual compaction. If the summary model is unavailable or fails, Po can start one fresh, tool-free child using `modes.planning.subagents.model` on another provider. Cancellation and oversized summary input do not start a child. If no safe summary is available, Po keeps the history intact.
- For the main agent in Plan mode, check the live session window first, then the registered fallback. Po adds 50%, 75% and 90% of the remaining capacity to the cycle baseline, subject to the native reserve. The first two checkpoints keep history. Idle does not force a cut. Ordinary caps and model overrides do not apply here.
- To change **when** ordinary sessions and subagents summarize, use `modes.autocompact.overrides`. The first case-insensitive `model` glob matching the session model sets absolute `tokens.pass1`, `pass2`, or `pass3` limits. For example `openai/gpt-*` matches a qualified name, while `gpt-*` matches a bare ID.

After saving, run `po doctor` to validate the configuration. Reopen Settings to check the effective model and thinking, then inspect the next compaction summary in session artifacts. If the wrong model handled it, check provider availability and the inherited settings before changing thresholds.
