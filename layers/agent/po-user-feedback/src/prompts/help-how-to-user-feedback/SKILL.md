---
name: help-how-to-user-feedback
description: Use structured questions to resolve ambiguous requirements in native Po sessions.
---

# User feedback

Use `feedback.ask` in code mode, or `ask_user_question` without code mode. With storage it saves a card and returns a receipt immediately. Keep working. Never poll: the answer arrives later as a steering message.

A call accepts 1 to 4 questions with 2 to 4 options each. Use `multiSelect: true` when several choices are valid. Do not add an `Other` option: the client supplies a custom-text row.

Deadlines default to 10 minutes and clamp to 1 to 1440 via `expiresInMinutes`. Answer and decline revive dormant sessions; expiry never does. Owed outcomes arrive on the next attach. Use `feedback.withdraw(id)` or `feedback_withdraw` for a question you answered yourself. An aborted call leaves the saved question intact.

Without storage, the blocking composer still returns readable text and `details.answers`, with `cancelled: true` on cancellation. A store that fails to open reports an error instead of silently switching to blocking.

During autonomous Voice, `ask_user_question` is unavailable. Ask by narrating and wait for the user's next ordinary message instead.
