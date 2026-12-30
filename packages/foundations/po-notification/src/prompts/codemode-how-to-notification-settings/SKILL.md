---
name: codemode-how-to-notification-settings
description: 'Turn the idle check and its feedback cards on or off through the notificationSettings namespace in Help mode: one model call tells a finished session from one waiting on the person'
---

# Configure idle checks and feedback cards

The idle check (`notifications.idleCheck`, off by default) runs when a top-level session settles with no background work left, after it stays quiet for `notifications.idleCheckDelaySeconds` (default 180, set on the settings page) and at least 10 conversation messages (tool calls and results do not count) have passed since the last check. It makes one model call, with `notifications.idleCheckModel` (a tier name `fast`, `standard` or `strong`, or a custom `provider/model-id`, set on the settings page). Unset uses the Fast tier, then higher tiers, then the session's own model; a custom model is tried first, then the same tier chain. The verdict is about the last agent message only; earlier messages are context. It decides:

- **Finished**: the usual "Po finished" notice goes out, exactly as with the check off.
- **Needs the person**: an attention notice ("Po needs your input") goes out instead, and the session shows as waiting in the session rail, Home, Live Activity and Voice. No "finished" notice follows.

With `notifications.idleCard` on (off by default) and durable User Feedback, an attended session can also save the agent's open questions as a card on Home and Activity. A card stays through later turns until it is answered, declined, withdrawn, replaced by a newer `feedback.ask` or `ask_user_question`, or expires after 24 hours without granting approval. If `idleCard` is off, the questions cannot be captured or saved, or the session is unattended or in autonomous Voice, the attention notice still works without a card.

The checker never answers for the person or changes tasks. Child sessions and Goal mode are skipped. A failed, slow (60 seconds) or superseded check sends nothing extra and the plain "finished" path runs. Each check costs one model call, recorded as auxiliary usage.

## Use it

```ts
await notificationSettings.read();
// { idleCheck: { host: { path, value? }, workspace?: { path, value? }, saved, active, reloadNeeded }, idleCard: { ... } }

await notificationSettings.set({ scope: 'host', idleCheck: true }); // the person approves
await notificationSettings.set({ scope: 'host', idleCard: true }); // one key per call
await notificationSettings.set({ scope: 'workspace', idleCheck: null }); // remove the override
```

- Workspace overrides host; with neither set a key is off. `saved` is what the files say, `active` is what this session uses. `idleCard` does nothing while `idleCheck` is off.
- `set` reloads this session, so the change applies on its next settle. Other running sessions keep their value until they restart. Say so when you report the change.
- Call `reload()` after the person edits `idleCheck` or `idleCard` by hand. Changes to the model or reasoning take effect in new or restarted sessions.
- Set `notifications.idleCheckThinking` in `config.yaml` to `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. It applies only to the idle check, defaults to `off`, and has no effect on models without reasoning support. Reasoning can add latency and cost.

## Mistakes to avoid

- Do not turn it on without being asked: it spends model calls on every settle.
- Pick the scope the person meant. "For this project" is `workspace`; "everywhere" is `host`.
- A file with an `error` was unreadable; its value was not changed. Report the error rather than writing over the file.
- Subagents cannot write; run `set` from the main agent.
