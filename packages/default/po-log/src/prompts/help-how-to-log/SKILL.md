---
name: help-how-to-log
description: Debug a Po agent using session-scoped failure and usage evidence. Distinguish missing telemetry from a healthy run, diagnose expensive or failed tools, and investigate deeper traces without exposing secrets or changing the sink.
---

# Debug a Po agent

Start with the user's symptom and an expected outcome. Identify the affected session and the shortest reproduction. Do not attribute a failure to the model before checking the tools and runtime it depends on.

## Read captured evidence

Load `codemode-how-to-logsink` and start with the current session's summary: `logsink.metrics({ groupBy: 'session', period: 'day', toolLimit: 10 })` for usage, issue counts by category and the costliest tool turns, then `logsink.agentIssues()` for the deduplicated failures behind those counts. Use `period: 'week'` only when the relevant run is older. When code mode is absent, call `logsink_metrics` and `logsink_agent_issues` with the same input.

`logsink.status()` tells unavailable storage apart from an empty window. `issueCount` describes the records inspected, not every failure that ever happened. Zero captured records does not establish that telemetry was working. Token coverage describes usage records, not completeness of the event stream. Tool token samples belong to the containing turn and are not exclusive tool cost.

If setup or capabilities are suspect, use `diagnose_setup` and the configuration, domain, mode, or skill guidance identified by the failed check. Preserve the current selection and unrelated settings.

## Investigate beyond the summary

Use `logsink.search` and `logsink.trace` for raw messages and trace bodies. Keep runtime/tool debugging queries in the current session. Trace queries enforce that scope before retrieval; a guessed trace ID is not authorization. Explicit bounded history is a separate workflow-improvement investigation, not an automatic fallback for missing session evidence. Do not open a sink or repair logging as part of diagnosis.

If no authorized reader is available, report that capability limitation. Do not invent evidence or enable a server, domain, or permission merely to make a query available.

## Propose and verify a repair

Separate observations from hypotheses. Present the smallest change and the expected verification. Configuration changes, model changes, package installation, authentication, restarts, and repairs use existing approval and permission boundaries. Help activation grants none of those actions by itself.

Never clear logs, restart or stop a sink as part of diagnosis, or paste credentials and raw private logs into a report. After an authorized change, reproduce the original symptom and report the observed result and remaining evidence gaps.
