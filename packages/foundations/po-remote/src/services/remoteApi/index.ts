import { PO_API_CALLER_LOCALITY_HEADER, type PoApi } from '@agimon-ai/po-core/packageApi';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoRemoteGateway } from '@agimon-ai/po-core/serverPlugin';
import { Cause, type Context, Effect, Exit } from 'effect';

import { RemoteStateReadError } from '../../dataTypes/remoteApiErrors';

/** Global package mount for the machine's Remote Control service. */
export function createRemoteApi(
  control: PoRemoteGateway,
  invocation?: Context.Service.Shape<typeof PoInvocation>,
): PoApi {
  return {
    basePath: 'remote',
    start(context) {
      if (context.scope !== 'host') throw new Error('Remote Control requires the global headless host.');
      const owner = new AbortController();
      const unavailable = () => Response.json({ error: 'Remote Control is closed.' }, { status: 503 });
      return {
        fetch(request) {
          if (owner.signal.aborted) return unavailable();
          // Paired devices use /api/remote on the tunnel; this mount drives host-only actions.
          if (request.headers.get(PO_API_CALLER_LOCALITY_HEADER) === 'remote')
            return Response.json({ error: 'Remote Control is local only.' }, { status: 403 });
          const origin = request.headers.get('origin');
          if (origin !== null) {
            let allowed = false;
            try {
              const parsed = new URL(origin);
              allowed = parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
            } catch {
              allowed = false;
            }
            if (!allowed) return Response.json({ error: 'That origin may not control this cockpit.' }, { status: 403 });
          }
          const from = new URL(request.url);
          const suffix = from.pathname === '/' ? '' : from.pathname;
          const target = new URL(`/api/remote${suffix}${from.search}`, 'http://po.local');
          const forwarded = new Request(target, request);
          // The Hono runtime still owns pairing, mutations, and transport shutdown.
          if (!invocation || request.method !== 'GET' || suffix !== '/tunnel/state') return control.fetch(forwarded);
          return invocation
            .runExit(
              Effect.tryPromise({
                try: (signal) => control.fetch(new Request(forwarded, { signal })),
                catch: (cause) => new RemoteStateReadError({ cause }),
              }),
              { signal: AbortSignal.any([request.signal, owner.signal]) },
            )
            .then((exit) => {
              // Never put the response or the read error in the span's terminal value.
              void Promise.resolve()
                .then(() =>
                  invocation.runExit(
                    Effect.withSpan(Effect.void, 'po_remote.read_state', { captureStackTrace: false }),
                  ),
                )
                .catch(() => undefined); // A telemetry defect must not replace the settled response.
              if (Exit.isSuccess(exit)) return exit.value;
              if (Cause.hasInterruptsOnly(exit.cause)) return unavailable();
              const failure = Cause.squash(exit.cause);
              const cause = failure instanceof RemoteStateReadError ? failure.cause : failure;
              throw cause instanceof Error ? cause : new Error('Remote Control state could not be read.', { cause });
            });
        },
        close() {
          owner.abort();
        },
      };
    },
  };
}
