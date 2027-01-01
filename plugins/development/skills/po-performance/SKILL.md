---
name: po-performance
description: Profile and optimize Po internals when session wake, sleep, prompt assembly, plugin DI, tool execution, CPU or memory scales poorly. Use for performance reviews and before changing service lifetimes.
---

# Po runtime performance

Ask what changed, who owns it, and what actually needs to run. A hundred plugins can advertise a hundred tools to a model without starting a hundred execution engines. A hundred sessions in one workspace should reuse the same definitions without sharing a caller's authority.

Read the repository instructions and the hierarchy, extensions and lifecycle sections of docs/architecture.md. Trace one real call from registration through disposal before moving work. Treat the following as design goals, not assumptions about the current implementation.

## Separate the triggers

- **Plugin composition:** Build the static dependency graph from contracts and proxy services once per compatible plugin set. Recompute affected edges when plugins are added, removed or replaced, or proxy contracts change. A provider rebinding behind an unchanged contract should update the binding, not rebuild the graph. Retire stale bindings. Never freeze live permissions into the plan.
- **Host and workspace:** Put shared infrastructure, migration metadata and provider connections on the host when safe. Keep repository indexes, parsed definitions and configuration caches in the workspace. Use existing Effect contracts, not process singletons. Share the plan, not mutable execution state.
- **Session wake and sleep:** Make the session a selector over those services. Bind identity, allowed capabilities, selection and cancellation. Subscribe only to events that must be observed. On sleep release listeners, timers and references without closing shared providers. Preserve durable work and its recovery path. Moving an unconditional scan to a background task still costs CPU and memory.
- **Before sending to the model:** Select permitted descriptions, schemas, instructions and current data. Reuse immutable metadata and assemble only the changing parts. Listing tools, rendering help and serializing a prompt must not resolve execution getters or start workers. Measure prompt bytes and preparation time separately from inference.
- **Invocation:** Only an actual tool call or authorized work such as recovery should construct its execution dependencies. Resolve the current provider, recheck permissions and approvals, and bind the caller's environment, filesystem and abort signal. Handle concurrent first use, failure, retry and disposal. Invocation is a lifetime, not a fourth server scope.

## Look for repeated work first

1. Trace plugin mounts and actual Effect root, service and lazy-loader executions. Declarations are not executions. Compare a second wake in the same workspace with a first wake elsewhere. Check repeated context snapshots, proxy wrappers, subscriptions, migration catalogs and telemetry sanitization. Preserve revocation and redaction.
2. Reuse a stable setup snapshot rather than repeatedly reading allocating getters. Keep changing selection, permissions and provider lookups live. Never retain a session through a workspace closure.
3. Cache pure parsing, not access decisions. For example, lint presets and domain discovery can reuse unchanged global and repository YAML after each caller reads it through its own filesystem. Bound the cache, check path and contents, isolate mutable results and test edits, deletion, malformed input and different homes.
4. Follow indirect initialization. In po-workflow, registration and observation can use a registry without creating a launcher, run service or recovery runner. Pass a callback to parked-run checks instead of constructing a launcher as an argument. Test empty wake, discovery, first launch, handoff and recovery of unfinished runs. Do not skip recovery just because a session has no messages.

## Budget each additional session

Target 1 to 2 MiB for creation or wake including the LLM loop, plus at most 6 MiB for a full one-million-token context. Aim for 7 MiB total with an 8 MiB ceiling, excluding shared host and workspace baselines. These are engineering targets, not measured results or a fixed token-to-byte conversion.

Select references on wake. Read the selected history when building a request. Avoid keeping the transcript, rendered prompt, serialized JSON and network buffers as simultaneous full copies. Stream where supported and release request buffers on completion or cancellation.

Compare empty and full sessions on a warm workspace using representative prose, code, multilingual text and tool results. Record actual token counts and encoded bytes. Check retained heap, external buffers and peak memory during assembly and sending separately. A post-GC average cannot prove a peak limit. Measure tool execution separately.

## Prove the change

- Use an isolated Po checkout and `--environment test`, never production. Verify the backend PID, loaded build, plugin set and workspace. Reject runs with package replacement, sync failures, restarts or health timeouts. Stop the test host afterward.
- Compare like workloads before and after. Separate cold startup, first wake, warm wakes, prompt assembly without a call, first and repeated calls, sleep, re-wake and shutdown. Keep sequential and concurrent trials separate. Check two sessions with different grants, plugin replacement, cancellation and cleanup.
- For attribution record timestamps, scope, plugin, service, count, elapsed time and heap delta. Flag GC, overlap and negative deltas; report usable sample counts. Do not sum nested mount and service measurements. Repeat latency trials without tracing and report the median and spread.
- For retention sample the same backend after settling and equivalent GC at 0, 1, 10, 30 and, when safe, 100 awake empty sessions. Estimate marginal live heap as (heap at 100 minus heap at 10) / 90. Report RSS separately; it includes heap. Repeat after sleep to check release. Compare first-use cost too.
- Report the change, evidence, regressions and remaining eager work. Ten empty wakes with zero launchers prove deferral, not lower retained memory. A smaller initialization heap delta is not a retained-memory saving. Mark an invalid comparison inconclusive.
