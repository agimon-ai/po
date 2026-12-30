# Worker event telemetry

`PO_OTLP_TRACES_URL` is an optional explicit Worker variable, not an ambient OpenTelemetry setting. Without an admitted URL there is no exporter and no telemetry `waitUntil`. Only HTTPS is admitted outside the loopback HTTP test path. The transport does not follow redirects. No deployment configuration enables it.

Pinned workerd does not use `CloudflareTracer`. The portable Effect OTLP pipeline is built inside each enabled event's drain, not in a long-lived Durable Object activation. Each drain owns its scope, transport and promises. Both timer and queue-threshold exports are disabled (infinite interval and a threshold strictly above the queue cap). The effect flusher and disposal have bounded waits; a fetch deadline also bounds the transport. Overlapping events never join another event's drain. Capacity is capped, and an outage may drop telemetry but cannot cause a business retry. Draining means attempting export, not confirmed remote delivery.

Only fixed event spans are exported: Worker and hosted gateway fetch, session and owner fetch/alarm and selected RPCs, identity fetch/alarm, network fetch/alarm/socket callbacks, workspace read and spreadsheet call. The resident session socket records synchronous protocol delivery, not the downstream lifetime of an asynchronous protocol turn. Nothing exports raw errors, logs, request data, IDs, attachments or metrics. Application/plugin telemetry is not attached to a long-lived edge activation; that would require its own attribution and event-lifetime proof.

## Retained boundary behavior

- Ingress auth refusals, redirects, proxy streaming, and 101 responses pass through unchanged. Unhandled Worker/DO rejection still goes through workerd's native boundary. Socket close codes, alarm retries, and storage transaction ordering stay with their original handlers.
- Owner/provider settings retain their existing owner-only response wording; identity and workspace binding checks retain their existing RPC refusals. Hosted auth still schedules its recovery alarm in `finally` and owns its cookies, audit and refusals.
- Hosted gateway maps upstream failures at the existing route owners. Notification transports retain their bounded request lifetime, non-retrying side-effect behavior and reason-only failure results. There is no telemetry added inside the notification transport.
- Billing remains fail-closed, with tenant mismatch distinct from an unavailable operation. Spreadsheet RPC still sends the existing missing-book sentinel when a call races a close. Neither adapter uses a managed runtime per operation.

## Wave 4 plan reconciliation

The plan calls for wiring the shared pipeline into `platform`, `poSessionObject`, and `poOwnerObject`. We reuse the shared `po-contract/observability` implementation, but intentionally **do not provide its `HostTelemetry` service to `CloudflarePlatformLive`**. The session and owner activation runtimes can wake, reload, or serve another caller after the event that initiated work has returned. The portable exporter can retain detached export fibers after a flush waiter times out. A single activation pipeline would therefore need proof that concurrently arriving events never join another event's export or continue with its I/O context. The dispatch-scoped path is the plan's fallback for that risk, not evidence that an activation-scoped exporter is safe or that one was tested and failed. Activation-wide app/plugin telemetry remains deferred until ownership and attribution across those lifetimes are proven.

The tradeoff is intentional: event spans are constructed after the handler settles using its elapsed time and a fixed outcome. They are roots, not parents of the work. No trace context, logger, or exporter is installed in application execution. `eventTelemetryWorkerd.test.ts` verifies the dispatch contract on the pinned runtime, including rejection identity, one execution, a sanitized RPC failure record, disabled silence, and bounded slow-collector drains.

The hosted gateway, auth object, and notification transports keep their existing application boundaries rather than moving response mapping, session cleanup, or send retries into telemetry:

- `CloudWebGateway.test.ts` tests the routing boundary, including browser abort during a relay upgrade: one broker exchange, one cancel, disposal of the late body, and the existing masked 503 and error-class-only cleanup notice.
- `PoAuthObject.worker.test.ts` and `PoAuthEmailOtp.worker.test.ts` exercise refusal without a session cookie, masked mail failure with a code-free diagnostic, and session validity across eviction and sign-out. Those responses, recovery scheduling, and auth diagnostics stay owned by the auth implementation, not the gateway exporter.
- `UnsendboxTransport.test.ts` and `UnsendboxPushTransport.test.ts` pin typed reason-only transport results and abort deadlines. An uncertain mail send is not replayed by the transport even when the result says it is retryable. The caller retains its existing retry and idempotency policy.

## Reproducing the local Worker and hosted gate

Run from the repository root with the workspace dependencies already installed and the Node/pnpm toolchain on `PATH`. Keep source and build artifacts unchanged for the duration of the gate. Use a clean environment and empty home so there are no provider credentials, signing keys, Worker account settings, telemetry bindings, or alternate fixture paths. The tests supply their own fixture credentials and use local workerd and loopback collectors/providers.

```sh
scratch=$(mktemp -d)
mkdir "$scratch/home" "$scratch/tmp"
env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin" \
  HOME="$scratch/home" TMPDIR="$scratch/tmp" CI=1 TERM=dumb \
  WRANGLER_SEND_METRICS=false NX_DAEMON=false NX_NO_CLOUD=true \
  /bin/bash -e -c '
    ./node_modules/.bin/nx run @agimon-ai/po-cloudflare:build --skip-nx-cache --parallel=4 --outputStyle=static
    (cd internal/apps/cloud && node scripts/build.mjs)
    (cd packages/cli/po-cloudflare && ./node_modules/.bin/vitest run \
      tests/worker.test.ts tests/edgeBuild.test.ts tests/effectEdgePackages.test.ts \
      tests/eventTelemetryWorkerd.test.ts tests/spreadsheetWorkerd.test.ts)
    (cd internal/apps/cloud && ./node_modules/.bin/vitest run)
  '
```

Do not substitute a direct hosted bundle build for the prerequisite Nx build. The hosted bundle reads the `dist/po-runtime-identity.json` files produced by the dependency build graph to verify current source provenance. Missing or stale provenance emits null content revisions, which Calendar must refuse. Check the hosted bundle's `contentRevisions` inventory for null entries before using it as compatible evidence. The hosted Space suite wraps the built Worker entry in a disposable fixture to forward wake requests, so it does not depend on the emitted gateway's function body. All other routes still use the real gateway, with its auth policy unchanged.
