---
name: codemode-how-to-model-tiers
description: "Read the host's background model tiers (fast, standard, strong), see which models Po is skipping after a credit, sign-in or rate-limit failure, explain the exact order a plugin would try, and in Help mode replace the tiers with host owner approval."
---

# Background model tiers with `modelTiers` and `modelTierAdmin`

The host keeps three ordered model lists for background work, lowest first: `fast`, `standard` and `strong`. Each tier
has 0 to 8 `provider/id` models; each entry may end in `:level` for its own thinking effort (Settings shows it as the Thinking picker on that row). An optional tier-wide effort applies to entries without one.

## Who uses which tier

| Plugin                  | Tier                                      | Own models tried first                                                         |
| ----------------------- | ----------------------------------------- | ------------------------------------------------------------------------------ |
| Wake checks             | `fast`                                    | none (then the wake planner model, then the session model)                     |
| Wake planner            | `wake.planner.model` when it names a tier | the session model when that tier has no healthy model                          |
| Summaries (autocompact) | `fast`                                    | the autocompact model                                                          |
| Voice                   | `fast`                                    | voice auto-capture model (when configured)                                     |
| Reviews and lint review | `fast`                                    | request, rule and configured review models (`po-review` default)               |
| Goal review             | `fast`                                    | a chosen tier follows its chain only; a custom `provider/id` stays exclusive   |
| Idle check              | `fast`                                    | the notification idle check model (when configured)                            |
| Team subagents          | `standard`                                | task, workflow, planning, agent and Team models; `strictModel` stays exclusive |

Order: the plugin's own models, then its tier, then each higher tier (never a lower one), then the session model.
Model settings that use the shared Model choice control (autocompact, idle check, voice correction, Plan, Team and Reviews)
may hold a tier name instead of a model: `fast`, `standard` or `strong` follows these tiers, and a custom
`provider/model-id` stays the plugin's own model.
With no tiers set, every plugin picks models exactly as before.

## Read (any session)

- `modelTiers.tiers()` returns all three tiers.
- `modelTiers.health()` lists models and providers cooling down. `billing` and `auth` mark the whole provider for 15
  minutes (cleared early by a sign-in or sign-out), `unavailable` marks one model for 10 minutes, `rate_limit` for 60
  seconds (or the provider's reset time), and `transient` after two failures in a row for 30 seconds. A restart forgets them.
- `modelTiers.explain({ consumer, tier, own?, exclusive?, session? })` shows the models a plugin would try now, in order,
  and which ones are skipped. Use it to answer "why did review use that model?" before changing anything.

When every candidate is cooling down, background work fails with `MODEL_TIER_UNAVAILABLE` and makes no provider call.
Tell the person when it can retry, or point them to Settings > Providers > Model tiers, where "Try again now" clears a
model's status.

## Change (Help mode only)

- `modelTierAdmin.read()` returns the saved tiers.
- `modelTierAdmin.set({ tiers: { fast?, standard?, strong? } })` replaces every tier; a tier left out becomes empty. The
  host owner sees each tier before and after on an approval card. If the tiers changed since the review, nothing is
  saved: read again and propose again, do not retry blindly.
- Only models from connected providers are accepted in Settings. Review models stay in their own settings.

## Fast-tier prompt writing checklist

Background prompts that run on the `fast` tier work best when instructions stay short and concrete. To inspect or override them, see `codemode-how-to-prompt-overrides`.

- Use named `###` sections for each part of the prompt.
- Write numbered steps, including the empty case and its exact answer.
- Include one full example per outcome with `reason` first.
- Require raw JSON with no code fence.
- Use plain words.
- Use `<...>` placeholders in copyable examples so small models do not copy sample text verbatim.
