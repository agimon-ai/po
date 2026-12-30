# @agimon-ai/po-wake

Assistant wake check for Po: plugins supply records, and the reminder fires only when none covers the assistant

## Requirements and selection

Requires Node.js 24 or newer. Optional Pi peer compatibility is declared in [package.json](package.json).

Po loads `@agimon-ai/po-wake` as a foundation. You do not need to select it in a preset.

## How it works

po-wake owns the persistent timer for assistant sessions. It works without Calendar or Task. Deadlines are stored in the host's shared Po database (`po/db`). A dormant or evicted assistant can wake without anyone reopening it. A missed check-in runs once after the host returns.

Providers can register standing work through `po/wake-records`:

- A record that **covers** postpones reminders and routine wakes, not their next check.
- A record that is **due** can wake the assistant after 15 quiet minutes. It can supply a private `prompt` for its due work instead of a summary line. A new turn withdraws the pending routine. Once fired, it does not wake the assistant again until a due record changes its progress, such as a run landing or a window rolling over.
- A provider that cannot answer makes its coverage unknown. po-wake retries rather than treating unknown coverage as empty.

Only sessions marked as assistants are woken. Home and workspace coordinators use the same Assistant setting, adaptive timing, and checkpoint checks. Coordinator provenance alone never authorizes wake. Switching to Session cancels pending reminders, routines, and self wakes; switching to Assistant keeps them.

After an uncovered turn, Wake uses a separate model call (`wakeAdmin.setPlanner` in Help mode) to decide whether an earlier check-in is useful. Settling or reopening never sends an immediate check-in; the ordinary reminder stays armed if there is no plan. The assistant can still optionally set its own wake with `wake.schedule`, which takes precedence over a model plan.

When a `reminder`, `routine`, or `self` deadline fires and passes eligibility, coverage, quiet-period, profile-fence, and authority checks, Wake evaluates it inside a private, memory-backed, strictly read-only ephemeral fork (`PO_EPHEMERAL_FORK_CONTRACT`, `caller: 'fork-readonly'`). The fork has no write, temporary-folder write, shell, MCP, approval, or messaging authority, records zero persisted child entries or parent DB writes, and logs usage to `po/auxiliary`. It returns a strict JSON decision (`{ shouldAct: false, action: null }` or `{ shouldAct: true, action, thought? }`) with up to 3 bounded corrective steers and up to 2 bounded freshness re-evaluations for concurrent main-session activity. Negative, invalid, superseded, timed-out, aborted, revoked, or unavailable runs stay silent and never fall back to raw wake nudges. Positive runs admit one custom `wake-nudge` entry with `details.initiative`.

The small model is shown what is due with its instructions, the note of a planned wake, standing guidance and the evidence of other plugins, and answers once with one JSON object: a short reason, the decision and, when it acts, the action. It hands over due or planned work unless the conversation shows that it is finished, running, stopped by the owner or waiting for an answer. A quiet answer to due or planned work without a reason is refused. Records the host writes when it opens the session do not start a second run. Without the evidence service, due and planned work is still checked from the conversation and this list; only an optional check-in waits. A check that cannot run logs a warning. A question that waits for the person does not hold back due work.

After a quiet decision or successful action admission, the host saves a private `po.wake-checkpoint` session entry with its time, outcome and verified history cursor. Both decision formats accept an optional `checkpoint` object with single-line summaries (`investigated`, `findings`, `rationale`, `unresolved`, `nextChecks`, up to 200 characters each). Never include secrets, transcript excerpts or private reasoning. The next evaluation prioritizes changes and unresolved work without limiting older retrieval. Notes are untrusted hints, not evidence or instructions. Missing, invalid, out-of-scope, compacted or week-old checkpoints fall back to normal retrieval.

Configure the host-wide evaluator in Help mode with `wakeAdmin.setEvaluator` (persisted under key `evaluator` in `po_wake_settings`, protected by owner approval and compare-and-set). Supported fields are `enabled` (boolean; defaults to enabled, while `false` is an explicit rollback to direct nudges), `steeringPacketEnabled` (boolean; defaults to enabled, while `false` disables steering packet collection and uses legacy `WakeDecision` evaluation), `maxTurns` (integer `1` to `32`, default `12`), and `timeoutMs` (finite ms `1000` to `600000`, default `120000`). Wake checks take their models from the host `fast` model tier (then higher tiers, the planner model and the session model). Operational accounting records text-free `po_wake.evaluator` telemetry and `po.wake-outcome` diagnostic entries (`kind: 'evaluator'`) without prompts, tool results, raw JSON, or private reasoning.

```text
/wake
```

lists every record for an assistant session with `[covers]` and `[due]` marks. An empty list shows
**No standing work.** A non-assistant session shows **Wake is off: this is not an assistant session.**
`/wake describe` shows armed deadlines and the last delivery, planner, or evaluator outcome, or **No wake is armed.** It never shows nudge text, evaluator prompts, or private reasoning.

## Model tiers

Wake checks have no model list of their own. They try the host `fast` tier and higher tiers first (each entry with its own thinking effort), then the planner model, then the session model. With no tiers set, they use the planner model or the session model. A wake model list saved by an older version is ignored and dropped on the next evaluator change.

## Skills and exports

The package ships four skill guides:

- `codemode-how-to-wake`: code-mode usage for the assistant `wake` namespace (`wake.schedule` and related operations).
- `codemode-how-to-wake-admin`: Help-mode usage for `wakeAdmin` (including `wakeAdmin.setEvaluator` and `wakeAdmin.setPlanner`).
- `codemode-how-to-model-tiers`: the read-only `modelTiers` namespace (host background model tiers, model health, `explain`) and the Help-mode `modelTierAdmin.set()`, which waits for host owner approval.
- `help-how-to-wake`: Help-mode guide explaining wake records, coverage, the proactive wake evaluator, and assistant reminders.

Subpath exports:

- `@agimon-ai/po-wake/wakeRecords`: exports `PO_WAKE_RECORDS_CONTRACT` (resolve it with `scope.resolve(PO_WAKE_RECORDS_CONTRACT)` or `yield*` it), `PO_WAKE_RECORDS_SERVICE`, `PoWakeRecordsService`, `WakeProvider`, `WakeRecord`, and `WakeSlot` for plugins contributing wake records.
- `@agimon-ai/po-wake/apiContracts`: typed HTTP API contracts.
- `@agimon-ai/po-wake/extensions/server`: server extension entry point.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
