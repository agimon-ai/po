# @agimon-ai/po-blocker

Po installs this foundation with the host. Use the session's `blockers` namespace to record blocked work without waiting for an answer. Use user feedback instead when a person needs to make a decision.

## Mount ownership

The host publishes operational blockers and the position view only after the blocker database is ready. The optional feedback source retains ownership of legacy decisions. Missing feedback coverage is unavailable, not a verified empty list. Private links are cleaned up on confirmed purge, not when a session disconnects.

Reports use a request ID for deduplication. Mutations require the last observed revision. On conflict read the current record before deciding whether a change still applies. Resolution is not permission to execute an action.
