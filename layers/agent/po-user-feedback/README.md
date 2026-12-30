# @agimon-ai/po-user-feedback

Ask structured questions through native Po clients, including sessions using autonomous Voice.

Part of the [Po distribution](https://www.npmjs.com/package/@agimon-ai/po).

With a ready `po/db` feedback store, questions are saved as cards in Activity and Home on web and native. Asking returns immediately. Answers, declines and expiry arrive later as steering messages. Keep working, never poll.

> **Alpha:** tool contracts may change between releases.

## Requirements

- Node.js 24 or newer
- A Po session client capable of answering select and input requests

## Install

The seeded `copilot` preset already selects `ask-user`. In another preset, append `ask-user` to its existing `layers`, keeping its other fields and layer order. If you override a home preset in `.po/presets.yaml`, copy the full entry first. For example, this adds questions to the seeded `minimal` preset:

```yaml
preset:
  minimal:
    description: Lean preset with Team delegation and persistent tasks.
    layers: [team, task, llm, workflow, calendar, ask-user]
```

The host stores questions at `<po home>/user-feedback/feedback.sqlite`. Questions survive restarts and cancellation of the asking call. Withdrawal closes a pending card without deleting its stored record immediately.

## Ask a question

```json
{
  "questions": [
    {
      "header": "Storage",
      "question": "Where should session results be stored?",
      "options": [
        {
          "label": "Project files",
          "description": "Easy to inspect and commit, but visible in the repository."
        },
        {
          "label": "User state",
          "description": "Keeps generated state outside the repository."
        }
      ],
      "multiSelect": false
    }
  ]
}
```

A call accepts 1 to 4 questions. Each question requires 2 to 4 options. Headers are at most 16
characters; option labels are at most 60 characters. Use `multiSelect: true` when several choices
are valid. An option can include a Markdown `preview` for meaningful visual comparison.

With storage, the tool returns a pending receipt `{ id, expiresAt }`. Answers arrive later as messages. Without storage, the blocking result still contains readable answer text and `details.answers`; cancellation sets `cancelled: true`. Do not add an `Other` option, the UI supplies a custom-text row.

## Client behavior

With code mode and storage, use `feedback.ask`, `feedback.pending` and `feedback.withdraw`. The equivalent direct tools are hidden only while both are bound. Otherwise use `ask_user_question` and `feedback_withdraw`. `expiresInMinutes` defaults to 10, clamps to 1 to 1440, and must be finite.

Answer and decline revive dormant sessions. Paused or gone sessions keep owed outcomes until they attach again. Expiry never wakes a dormant session. Delivery is at least once with a fixed message key. Withdrawal confirms immediately and produces no later message. Withdrawn records are marked delivered for cleanup; delivered terminal records are cleaned up after seven days at startup.

Without a host database, the existing blocking composer questionnaire is unchanged. A store that fails to open reports its error and does not silently fall back.

When Notification's optional idle check is enabled, it can save the questions an attended session
left for you after its background work ends. These cards use the same Home and Activity surfaces.
An idle card lasts up to 24 hours. Starting a new turn, including an internal wake, silently withdraws inferred cards only. A reload without a turn leaves them pending. An explicit `feedback.ask` or `ask_user_question` replaces an inferred card in the same commit, without sending an outcome. A new idle check adds no card while any card for the session is still pending.
Expiry is not approval. Unattended, child, Goal mode and autonomous Voice sessions do not get these cards.

## Autonomous Voice

While autonomous Voice mode is active, `ask_user_question` leaves the active tool set. Voice already
speaks its own question through `narrate` and then waits for the spoken reply, so keeping a
questionnaire tool alongside it asks the same thing twice. The agent asks by narrating, and the
answer arrives as an ordinary user message.

The native tool restriction composes with other restrictions and restores questionnaire availability when autonomous Voice deactivates.

## Skills

The package ships two skills, indexed in [llms.txt](llms.txt):

- [codemode-how-to-user-feedback](src/prompts/codemode-how-to-user-feedback/SKILL.md): pinned guide for `feedback.ask`, `feedback.pending`, and `feedback.withdraw`.
- [help-how-to-user-feedback](src/prompts/help-how-to-user-feedback/SKILL.md): Help-mode reference for structured questions and blocking/Voice fallbacks.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).

## Storage

The host applies the `feedback` migration contribution on SQLite or PostgreSQL before the queue binds. On upgrade, the binding checks for the old `<po home>/user-feedback/feedback.sqlite` and imports legacy rows once, retaining the file for rollback. Confirmed session purges remove the session’s feedback rows.

### Pausing new blockers (rollback)

To stop creating new blockers on a host without deleting or hiding existing ones, set `PO_FEEDBACK_BLOCKERS_DISABLED=1` (or `true`) in the host environment and restart the host. New blocker requests are refused without falling back to expiring questions. Authorized reads, updates, withdrawals, objective closures and supervisor or owner decisions for existing blockers keep working. Unset the variable (or set it to `0` or `false`) and restart to re-enable new blockers.
