# Po Session

Portable session runtime and contracts for Po.

The root exports agent runs, background work, child reports, delivery, and
coordinator policy. Portable contracts are available at `./childProcess`,
`./delegation`, `./runnerLaunch`, `./narration`, and `./mcpOutbound`.
Use `./legacyContext` to project legacy ISO-timestamped Pi session entries into
context messages without loading Pi. This replaces `sessionEntryToContextMessages`
from `@agimon-ai/po-core/headless`.

Node hosts import `createRequestReceipts` from `@agimon-ai/po-session/history`
instead of `@agimon-ai/po-core/history`. Receipt contracts remain in
`@agimon-ai/po-core/packageApi`.

Use `@agimon-ai/po-session/access` for access checks, route policy and sharing.
Node hosts use `@agimon-ai/po-session/history` for the open-session registry
codec and interfaces, `moveSessionWorkspace`, `readSessionGitStatus`,
`readSavedSelection`, and read-only SQLite paging via
`readSqliteTranscript`, `readGroupedSqliteTranscript`, `readTranscriptItemsSqlite` and `readActivityRunSqlite`. The `OpenSessionRecord` type
stays in `@agimon-ai/po-core/history`, and shared access types stay in
`@agimon-ai/po-core/packageApi`.

Import `sessionAttachmentRoot` and `writeSessionAttachment` from
`@agimon-ai/po-session/attachments` instead of the core server barrels. Node
writes require private host storage; Workers refuse both operations. Shared
size and MIME constants now live in `@agimon-ai/po-contract/sessionFiles`.

Use `@agimon-ai/po-session/historyQuery` for the portable history engine that
backs the `history` code-mode namespace: `searchSessionHistory`,
`listSubagentResults`, `summarizeHistoryTags`, `readSessionHistoryEntry`,
`readSessionHistoryAround`, `sliceLines` and `buildCompactedTaggedDigest`. They
run over an injected `HistorySource` (the session's indexed reads), so they are
Worker-safe and never scan a whole transcript. `buildSubagentEntryMetadata` builds
the bounded tags and attributes writers attach to subagent deliveries: one
`subagent:result` per run or leg, `subagent:journal` or `subagent:wake` for other
copies, and `subagent:intercom` for messages.

This library does not mount extensions. Node and Worker hosts compose it through
`@agimon-ai/po-network`. Effect 4.2.1 scopes own background workers and timers,
while the public session service contracts remain synchronous or Promise-based.
