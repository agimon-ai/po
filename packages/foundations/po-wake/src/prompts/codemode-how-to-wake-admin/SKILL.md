---
name: codemode-how-to-wake-admin
description: "Explain why a trusted assistant session wakes when it does, change the selected profile's wake defaults, and set host-wide wake evaluator and planner settings through the wakeAdmin namespace in Help mode."
---

# Configure wake settings with `wakeAdmin`

`wakeAdmin` is available to the main agent of any session in Help mode. If `discover` does not list it, do not try to call it. How the wake decides is in `help-how-to-wake`.

- Start with `wakeAdmin.read()`. It answers "why now?": whether this is a trusted assistant session, the effective period and
  where it comes from (session override, profile, or default), every armed deadline (slot, time, origin), the saved
  profile block with its revision, what the session has applied, and the host evaluator and planner settings. It never shows a
  planned nudge's text, evaluator prompts, or private reasoning. Outside a trusted assistant session, or without a profile, only `planner` and `evaluator` are meaningful.
- `read().load` shows how wakes keep up on this host since it started, as numbers only: `dueToHandled` (wait from first due
  until handled, across retries), `deliveredToFinished` (length of the turns wakes started), `waiting`, and `running`. A long
  `longestRunningMs` is hung work, not a slow queue. The three delivery slots do not limit running turns.
- A session's own period wins over the profile's. Changing the profile does not move a session that sets its own.
- `wakeAdmin.setProfileDefaults({ period?, minPeriod?, maxPeriod?, prompt? })` changes only the selected profile's `wake` block. Left-out
  keys keep their saved values; `null` removes a key. The host owner reviews the merged result before anything
  is saved. Periods run from 15 minutes to 7 days (`30m`, `2h`, `1d`). At least one of `period` or `maxPeriod` must remain set. An explicit legacy `period` alone stays fixed; `minPeriod` and `maxPeriod` configure adaptive bounds (missing `minPeriod` defaults to the 15 minute floor or one quarter of `maxPeriod`, whichever is larger, capped at `maxPeriod`).
- `wakeAdmin.setPlanner({ model?, thinkingLevel? })` sets the side planner for every trusted assistant session on this host, saved under `wake.planner` in the host config.yaml. `model` is
  a tier (`fast`, `standard`, `strong`) or `provider/model-id`; `thinkingLevel` is `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Left-out
  keys keep their values; `null` clears one, so the planner uses the current session model or its default
  reasoning. The host owner approves the change.
- `wakeAdmin.setEvaluator({ enabled?, steeringPacketEnabled?, maxTurns?, timeoutMs? })` configures the read-only proactive wake evaluator for every trusted assistant session on this host, saved under `wake.evaluator` in the host config.yaml. Its models come from the host `fast` model tier (then higher tiers, the planner model and the session model); change them with `modelTierAdmin.set()` (`codemode-how-to-model-tiers`), not here. `enabled` is a boolean (defaults to enabled); `steeringPacketEnabled` is a boolean (defaults to enabled; set `false` to disable steering packet collection); `maxTurns` is an integer from `1` to `32` (default `12`); `timeoutMs` is a finite number from `1000` to `600000` (default `120000`). Left-out keys keep their saved values; `null` removes a key so defaults apply. Setting `enabled: false` is an explicit rollback that disables evaluator runs and sends direct nudges instead. The host owner approves the change.
- If the profile, evaluator, or planner settings changed after the review, the save is refused. Read again and propose again;
  do not retry blindly.
- A read-only profile (no saved revision) cannot be changed here. Tell the person where it is defined instead.
- After a save, `active: true` means this session re-applies the profile once the current tool round ends.
