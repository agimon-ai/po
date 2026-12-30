---
name: codemode-how-to-calendar-admin
description: Inspect and change this host's Calendar events through the calendarAdmin namespace.
---

# Use calendarAdmin

`calendarAdmin` is available to the main assistant in normal mode. Discover it for signatures, then use it through `exec`. Use the normal `calendar` namespace for your own scheduling; use `calendarAdmin` only to unblock an event you cannot reach otherwise, such as one owned by another session.

- `calendarAdmin.list` pages events on this host. Reading needs no approval.
- `calendarAdmin.update(id, patch)` and `calendarAdmin.cancel(id)` change one event by its exact id. Every write asks the host owner, including your own events. A teammate cannot approve it. The review shows the event, its owner and the change, and the write is refused if the event or its owner changed after the review. Cancelling keeps the event's history.
- `calendarAdmin.delete(id)` permanently removes one already-cancelled event and its Calendar run history from this host. Use it only when the person explicitly asks for permanent deletion. List cancelled events first to confirm the exact id. Runs and deliveries must have settled. This does not delete sessions started by the event.
- Writes never run from a script. They run only after the owner approves.

## Refusals

- Events scheduled through Cloud (central jobs) are refused. Updating plugin-managed (`source`) events is refused, though cancelling a plugin-managed event through `calendarAdmin.cancel(id)` is allowed under host-owner approval. Do not look for a workaround.
- Events on another host are refused. There is no run-now, pause or resume here.
- If the host cannot administer Calendar, the call fails with nothing run. Do not retry; tell the person.

## Mistakes to avoid

- Do not pass a review marker yourself. It is reserved and refused.
- Do not guess an id. List first, then name the exact event.
