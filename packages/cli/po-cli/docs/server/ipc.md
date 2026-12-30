# Client protocol

The headless host exposes authenticated HTTP routes and scoped WebSockets. Agent execution, package dispatch, and persistent session storage stay in that process; clients do not send raw shell commands over a private filesystem transport.

## Route hierarchy

| Scope     | Resource                                               | Package APIs                                                               | WebSocket                                                 |
| --------- | ------------------------------------------------------ | -------------------------------------------------------------------------- | --------------------------------------------------------- |
| Host      | `/api/settings`                                        | `/api/plugins/<base-path>`                                                 | `/api/ws`                                                 |
| Workspace | `/api/workspaces/<workspace-id>`                       | `/api/workspaces/<workspace-id>/plugins/<base-path>`                       | `/api/workspaces/<workspace-id>/ws`                       |
| Session   | `/api/workspaces/<workspace-id>/sessions/<session-id>` | `/api/workspaces/<workspace-id>/sessions/<session-id>/plugins/<base-path>` | `/api/workspaces/<workspace-id>/sessions/<session-id>/ws` |

Workspace settings use `/api/workspaces/<workspace-id>/settings`. Scope is fixed by the path. A session addressed through another workspace returns `404`; handler lookup starts at the addressed scope and falls back to the nearest ancestor serving the API. Retired flat session routes, singular `/api/plugin`, and `/api/pi` have no aliases.

Admit a local workspace with `POST /api/workspaces` and a root, then create/list sessions under its `/sessions` collection. `POST /api/sessions` without a working directory creates a session in the host-managed Default workspace, admitting it on first use. These are local-host contracts; a cloud workspace does not accept a local repository root.

`GET /api/health` is a public readiness check. The low-level listener accepts an optional `token`, so loopback is not authentication. When a token is configured, normal control clients authenticate with `Authorization: Bearer <token>` or `x-po-token`. WebSocket clients can supply the capability in upgrade headers; avoid token query strings because URLs may be logged. Explicit package/public authentication routes have their own narrow policies.

## Typed WebSocket services

The socket carries Chord link frames through Po's protocol adapter. Import client contracts from `@agimon-ai/po-core/sessionProtocol` rather than depending directly on a particular Chord version.

The host socket offers the aggregate hub view. Workspace/session sockets restrict attachments and operations to their addressed scope. Session objects expose typed prompting, steering, queue, model, compaction, rewind, extension-response, and query operations. The shared contracts and [compiled export](api-export.md) define the exact current methods and payloads.

A prompt can wait for acceptance or settlement. Acceptance is authoritative submission, not completion. Do not retry a mutation merely because its response was lost. Context cancellation and turn abort also have distinct ownership.

## State and history

Replicated session state includes settings, lifecycle/live execution, queue, revision, and presentation projections. Saved transcript pages come from the SQLite session store; they are not reconstructed from WebSocket progress events.

A reconnect receives current service state. Presentation/event windows are bounded, and branch changes can invalidate old projections. Resnapshot or use typed queries on revision gaps and dropped-event indicators. Request transcript pages when history is needed; do not infer missing history from an empty live window.

### Session recovery

Automatic recovery has a 60 second deadline (`failed`, `recovery_timeout`), distinct from the 10 second required profile wait (`failed`, `profile_timeout`). Both retry after cleanup under the same capped policy. Owner cancellation (`dormant`, `cancelled`) does not retry.

`/api/health` signals that the host is listening, not that its assistants have reopened. The host restores saved assistant sessions after listen; concurrent Wake requests join the same open. For automatic recovery, a saved named profile must resolve and its provider must be ready before resumed work is admitted. Temporary dependency failures retry with capped backoff without holding up the rest of the boot queue. An unavailable profile that did not resolve after its catalog became ready stays dormant until corrected. The crash-loop pause still applies to automatic recovery; explicit Wake can retry.

Manual Wake and history resume wait up to 10 seconds for the saved profile, including remote sources that register or publish late. If the wait expires, the session opens with Agent: None and one warning. No default or late profile is applied. The next reopen retries the saved name unless you explicitly select None or another profile. A changed owner or unavailable provider still blocks startup. Automatic callers cannot use a manual timeout as a successful restore.

The hub authority owns startup attempts and phases. The Node host retains result joins, request reservations, workflow validation, persistent records, retry timers (15 retries with a 30 second maximum delay), and the crash budget. Idle recycle checks the authority for open attempts.

The `po/session/recovery` direct event, headless logs and `po_server.session_recovery` telemetry project the authority's recovery transitions: `opening`, `waiting_profile`, `waiting_provider`, `waiting_plugin`, `ready`, `failed`, `paused`, `stopping`, `dormant`, and `removed`. The direct event payload is `{ attemptId, trigger, phase, reason }`. A crash pause before any attempt uses attempt ID `0` and trigger `boot`. These describe recovery, not the bot's current turn. Events use fixed reason codes, not credentials or profile contents.

`ready` means startup hooks and gates admitted resumed work. It may precede public hub registration, which can still fail. Use the hub's live session registration, not `ready` alone, to determine whether a session is live. Concurrent Wake requests continue joining the host's result until publication and dormant metadata replay finish.

## Package dispatch

The listener removes the full scope and package prefix before calling a package handler. For example, `/api/workspaces/w/sessions/s/plugins/runner/runners/r1/log` reaches `runner` as `/runners/r1/log`.

Handlers run with host-supplied scope and caller capabilities. A valid listener token does not validate an operation's body, constrain its file paths, or make it safe to return secrets. See [Package APIs](api.md) and [Security](security.md).
