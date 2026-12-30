# @agimon-ai/po-log

Session metrics, findings, and sink status for Po.

Part of the [Po distribution](https://www.npmjs.com/package/@agimon-ai/po).

The extension aggregates telemetry it observes in-process and can query historical data from
[`@agimon-ai/po-logsink`](https://github.com/agimon-ai/po/blob/main/packages/tooling/po-logsink/README.md).

> **Alpha:** metric attribution and UI contracts may change between releases.

## Requirements

- Node.js 24 or newer

## Install

`po init` includes Log in `default.packages` in `~/.po/presets.yaml`. The checkout’s `.po/presets.yaml` can override the home config. Remove it
or move it to a named layer to change which presets load it.

## What is collected

The in-process aggregator tracks operational records such as turn token totals, cache use, tool
calls and failures, operation durations, recent errors, and event counts. It derives findings from
those records without requiring an external sink.

Historical panels resolve a sink over HTTP first and then use the Log Sink CLI fallback. Without a
reachable sink, current-session headline metrics, findings, errors, and tool metrics still work;
historical top-consumer and burn-rate views are unavailable. Sink failures are reported in status
rather than failing the session.

Turn cost attribution is contextual: when a turn invokes several tools, the emitted turn total can
be associated with each participating tool. This is not a precise per-tool share.

## Telemetry controls

Local session logging is on by default. Set `PO_LOG_DISABLED=1` before starting Po to stop
this extension from collecting or exporting new session records. This does not delete history
or disable other host logs. To keep local metrics but stop export, set `AGENT_TELEMETRY_DISABLED=1`.

| Variable                   | Effect                                                 |
| -------------------------- | ------------------------------------------------------ |
| `AGENT_TELEMETRY_DISABLED` | Disables the extension's telemetry export              |
| `OTEL_SDK_DISABLED`        | Disables OpenTelemetry SDK export                      |
| `AGENT_OTEL_TRACES`        | Enables/disables trace export; logs can remain enabled |

File fallback is opt-in through host options. The absence of a configured or reachable endpoint
does not prevent in-process aggregation. Exceptions and caller-supplied attributes can still be
sensitive; do not assume "metadata" is harmless.

## Code mode (`logsink` namespace) and Help guidance

The session plugin exposes the read-only `logsink` code-mode namespace (`status`, `search`, `agentIssues`, `trace`, `stats`, `services`, `metrics`) backed by `@agimon-ai/po-logsink`, along with direct `logsink_*` tool fallbacks when code mode is unavailable. Queries default to the current session and require explicit time bounds for cross-session history; they never start, stop, clear, or repair the collector.

The package ships two skill guides:

- `codemode-how-to-logsink`: code-mode usage for the `logsink` namespace.
- `help-how-to-log`: Help-mode diagnostic guide for inspecting session metrics, deduplicated agent issues, search results, and traces.

## Verify

In Code Mode, run `await logsink.status()`. Expect an availability result; an unavailable sink is different from an empty search.

## Exports

- `@agimon-ai/po-log`: root package exports.
- `@agimon-ai/po-log/metrics`: in-process session metrics aggregation helpers and types.
- `@agimon-ai/po-log/metricsSource`: HTTP and CLI metrics source readers.
- `@agimon-ai/po-log/metricsStore`: session metrics store interfaces and implementation.
- `@agimon-ai/po-log/apiContracts`: typed HTTP API contracts for log metrics routes.
- `@agimon-ai/po-log/extensions/server`, `./extensions/web`, `./extensions/native`: host, web, and native extension entry points.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

Maintained by [Agimon](https://agimon.ai/about).

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
