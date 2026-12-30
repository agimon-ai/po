---
name: codemode-how-to-logsink
description: 'Find out what went wrong and what it cost: captured failures, token usage, logs and traces. Use when debugging a tool or runtime error in this session, or when reviewing past sessions to improve a workflow.'
---

# Read Log Sink evidence

Use the base `how-to-codemode` guide, then `discover({ namespace: 'logsink' })` for signatures. These methods only inspect retained data. They never start, stop, clear, migrate, or repair the collector. When code mode is absent, use the equivalent `logsink_*` direct tools. A host without local SQLite access reports a capability limitation, not a healthy run.

## Check availability first

```ts
return await logsink.status();
```

Results contain `scope` and `data`. `data.available` means retained storage can be read, not that the collector is running or currently capturing. Missing storage is not an empty successful query. No capture means no evidence, not no failures. A stopped collector can still have useful history. Report query errors separately and never start a collector as part of investigation.

## Debug runtime and tools within this session

Omit `scope` to stay in the current session. Do not widen a debugging query just because its result is empty.

```ts
const issues = await logsink.agentIssues({ limit: 20 });
return { scope: issues.scope, ...issues.data };
```

Read aggregates before samples: `uniqueIncidents`, `totalIssues`, `byCategory`, `byTool`, and `byErrorType`. Repeated `occurrenceCount` can be one noisy incident, not many independent failures. Check `coveragePercent` and `truncated` before treating a window as complete.

For expensive tools:

```ts
const report = await logsink.metrics({ groupBy: 'session', toolSort: 'p90-total-tokens', toolLimit: 10 });
return { scope: report.scope, totals: report.data.totals, tools: report.data.tools };
```

Token coverage measures usage records, not event-capture completeness. Tool token distributions describe the containing turn, not exclusive per-tool shares. Low cache use is evidence to investigate, not proof of a changing prompt prefix.

Use `services` and `stats` to find the relevant subsystem. `search` handles structured filters without text, or FTS with `query`. Both default to the last 24 hours (endTime defaults to request time, startTime to 24 hours before endTime), `limit: 100` and `offset: 0`. Explicit bounds take precedence. Cross-session searches require `scope: 'history'` and both explicit ISO bounds.

By default, even FTS returns exact chronological results, newest first (`order: 'desc'`, event timestamp descending, then rowid descending). Use `order: 'relevance'` only with a text query to rank by relevance instead. Request `includeTotal: true` only when you need an exact count. Otherwise `data.total` is omitted, not zero. Search supports filters and FTS only; semantic/hybrid search is not part of this read-only API. Preserve returned truncation indicators and narrow the window when necessary.

Use `trace({ traceId })` only for a trace identified in relevant evidence. The query enforces the selected scope, including traces shared by multiple sessions. A guessed trace ID does not authorize broader access.

## Inspect tool, code-mode, and skill usage

Use `logsink.usage()` for a paginated, stably sorted list joining available session inventory (direct tools, callable code-mode methods, and skills) with observed usage events:

- Tools come from `po.tool_result` and `po.child.tool_result` (`tool.name` / `tool_name`).
- Code-mode methods come from `po_codemode.member_call` (`operation`, `outcome`, `code`). Failures count `error` and `blocked` outcomes. Read `memberReliability` on observed methods and filtered totals before pagination. Errors, blocked, pending, unknown and succeeded are separate. Recovered calls are successes with a positive `warning_count`, counted once even for multiple warnings. Older successes may lack warning telemetry. Do not add enclosing tool failures to member errors: totalFailures counts events, not distinct incidents.
- Skills come from `po_codemode.skill_load` (`skill`), which records successful loads only; skill `failures` is `null` (unknown).

```ts
const usage = await logsink.usage({ type: ['tool', 'codemode', 'skill'], sort: 'calls', order: 'desc', limit: 25 });
return { scope: usage.scope, coverage: usage.data.coverage, totals: usage.data.totals, items: usage.data.items };
```

Filter by `type`, `package` (from live inventory), or time bounds (`startTime`, `endTime`; add `scope: 'history'` for cross-session reads). Sort by `calls`, `sessions`, `failures`, `last-used`, `name`, `type`, or `package` with `order: 'asc' | 'desc'`. Unknown (`null`) values always sort last.

Distinguish unknown from zero:

- `usageStatus: 'unknown'` with `calls: null` means usage cannot be measured as zero: retained storage was unavailable (`coverage.reason: 'missing-database'`), no events were observed for that entire class in the window (`coverage.observedEvents[type] === 0`), or the observed join was truncated (`coverage.truncated: true`).
- `usageStatus: 'observed'` with `calls: 0` means storage was read, the join was not truncated, at least one event was observed for that item's class in the window, and no matching event occurred for that item.
- `package: null` and `inInventory: false` mean the item was observed in logs but is not in the current inventory snapshot.
- `coverage.observedEvents` shows how many events of each type were seen in the window.

## Continue a list

Every list query accepts `offset` (default 0) and `limit` (1 to 1000). Search, trace, issues, stats and services default to 100 items. Read `data.pagination`: `hasMore` indicates another page and `nextOffset` is a number or `null` at the end. Repeat the same query with that offset, keeping scope, filters, order and limit unchanged. Do not use `truncated` as the continuation signal: issue truncation describes scan coverage, and search pages can omit matches. For search, pin the first page’s `window.startTime` and `window.endTime` on every subsequent request.

```ts
const input = { service: 'po', limit: 20 };
const first = await logsink.search(input);
if (first.data.pagination.nextOffset === null) return first;
return await logsink.search({ ...input, ...first.data.window, offset: first.data.pagination.nextOffset });
```

Metrics pages three lists independently: `limit`/`offset` for groups (default 50), `toolLimit`/`toolOffset` for tools (default 20), and `timelineLimit`/`timelineOffset` for timeline buckets (default 100). Each list has its own metadata under `data.pagination.groups`, `.tools` or `.timeline`. Advance only the list you need. Metrics totals and statistics `totalEntries` cover the full matching scope, not just the page. Issue pages contain deduplicated incidents from the same bounded scan; totals and coverage do not shrink when paging samples.

Offset pages read live data, not a frozen snapshot. Concurrent ingestion or retention can shift rows. For repeatable investigations, use explicit fixed time bounds, preserve them on every request, and avoid unbounded collect-all loops. If a result exceeds the size cap, lower the relevant list limits or narrow the window. Raw structured results remain available to code mode; transcript copies may keep fewer rows.

For a current-session health summary, call `metrics({ groupBy: 'session', period: 'day', toolLimit: 10 })`, then `agentIssues()`. Help activation does not grant additional access or repair permissions.

## Compare history to improve a workflow

History is an explicit choice for cross-session investigation, not the default debugging path. Supply both ISO time bounds and narrow by workflow, service, agent, or session when possible. Retained session identifiers are opaque exported keys: use keys returned in results for history filters. The default scope maps the active session to its stored key automatically. The host-local global collector can include several repositories; instance identity is not an access-control boundary. Use the existing host/tool authorization boundaries and the user's requested scope.

```ts
const endTime = new Date().toISOString();
const startTime = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
const report = await logsink.metrics({ scope: 'history', startTime, endTime, groupBy: 'session', limit: 20 });
return { scope: report.scope, totals: report.data.totals, groups: report.data.groups };
```

Use the same explicit scope and bounds for follow-up issues, search, and traces. Do not accidentally drop filters when chaining calls. Quote the effective scope and time window in findings. Prefer patterns repeated across sessions over one anecdote, and distinguish total occurrences from unique incidents.

## Guardrails

- All inputs and results are structured JSON. Use `discover`, do not parse tool display text or invent parameters.
- Result limits and scan bounds apply. Reads time out after 25 seconds; split a large history window rather than increasing it indefinitely.
- There are no database-path, endpoint, SQL, or collector lifecycle selectors. Do not bypass these boundaries through shell commands.
- Reads do not change database contents, schema, or application caches. SQLite can maintain WAL/SHM coordination sidecars to read live records.
- Logs may contain identifiers, working directories, errors, caller attributes, and private data. Aggregate first; do not paste secrets, prompts, raw tool inputs, or private trace bodies into reports.
- Never clear retained evidence, restart a shared sink, or enable telemetry just to obtain data. Setup changes require separate authorization.
- Report observed evidence separately from hypotheses. Empty or truncated results cannot establish that a run was healthy.
