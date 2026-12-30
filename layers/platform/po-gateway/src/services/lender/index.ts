import {
  createModelGatewayExecutor,
  hostModelGatewayUpstreamLimit,
  modelGatewayOptions,
  type HostRequests,
  type ModelGatewayHostRuntime,
} from '@agimon-ai/po-core/modelGateway';
import type { PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { poApiCallerFrom } from '@agimon-ai/po-core/packageApi';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, type Context } from 'effect';
import { Check } from 'typebox/value';

import { asGatewayError } from '../../dataTypes/gatewayErrors';
import { apiContracts } from '../../schemas/apiContracts';
import { GatewayCatalogSchema, SharingWriteSchema, type GatewayCatalog } from '../../schemas/gateway';
import type { createGatewayConsent } from '../consent';
import { invoke, readText } from '../gatewayIO';

const PREFIX = '/api/plugins/gateway';
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_BUFFER_BYTES = 1024 * 1024;

type GatewayCallOutcome = 'completed' | 'error' | 'aborted';
function requestText(request: Request, limit: number, onNotice: (message: string) => void) {
  if (Number(request.headers.get('content-length')) > limit)
    return Effect.fail(asGatewayError(new Error('Request is too large.')));
  return request.body ? readText(request.body, limit, onNotice).pipe(Effect.timeout(10000)) : Effect.succeed('');
}

export function createGatewayLender(options: {
  runtime: ModelGatewayHostRuntime & { refresh?: () => Promise<unknown> };
  hostRequests: HostRequests;
  homeDirectory: string;
  consent: Effect.Success<ReturnType<typeof createGatewayConsent>>;
  signal: AbortSignal;
  authorizeOwner?: (request: Request) => Promise<boolean>;
  peers: () => Promise<{ hostId: string; machineName?: string; status: 'ok' | 'unreachable' | 'no-https' }[]>;
  onNotice: (message: string) => void;
  invocation: Context.Service.Shape<typeof PoInvocation>;
  onCall?: (event: {
    hostId: string;
    provider: string;
    model: string;
    bytes: number;
    durationMs: number;
    outcome: GatewayCallOutcome;
  }) => void;
}) {
  const executor = createModelGatewayExecutor({
    modelRuntime: options.runtime,
    caps: { maxResponseBytes: 32 * 1024 * 1024, maxLifetimeMs: 15 * 60_000 },
    upstreamLimit: hostModelGatewayUpstreamLimit(),
  });
  const runs = new Map<AbortController, string>();
  let closed = false;
  const abortProvider = (provider: string) => {
    for (const [controller, id] of runs)
      if (id === provider) controller.abort(new Error('Model sharing was turned off.'));
  };
  const refresh = Effect.suspend(() =>
    options.runtime.refresh ? Effect.promise(() => options.runtime.refresh!()) : Effect.void,
  );
  const catalog = Effect.gen(function* () {
    yield* refresh;
    const models = yield* Effect.promise(() => options.runtime.getAvailable());
    const grouped = new Map<string, Array<(typeof models)[number]>>();
    for (const model of models) {
      const group = grouped.get(model.provider);
      if (group) group.push(model);
      else grouped.set(model.provider, [model]);
    }
    const providers = options.runtime.getProviders();
    const result: GatewayCatalog = {
      machineName: options.hostRequests.machineName,
      providers: providers
        .filter(
          (provider) =>
            !provider.id.startsWith('shared-') &&
            options.consent.shared(provider.id) &&
            options.runtime.hasConfiguredAuth(provider.id),
        )
        .map((provider) => ({
          id: provider.id,
          name: provider.name,
          models: (grouped.get(provider.id) ?? []).map((model) => ({
            id: model.id,
            name: model.name,
            reasoning: !!model.reasoning,
            input: ['text' as const],
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            cost: {
              input: model.cost.input,
              output: model.cost.output,
              cacheRead: model.cost.cacheRead,
              cacheWrite: model.cost.cacheWrite,
            },
          })),
        })),
    };
    if (!Check(GatewayCatalogSchema, result)) throw new Error('The shared model catalog is invalid.');
    return result;
  }).pipe(Effect.withSpan('po_gateway.read_catalog'));
  const failure = (error: string, status: number) => Response.json({ error }, { status });
  const close = () => {
    closed = true;
    for (const controller of runs.keys()) controller.abort(new Error('Model sharing is stopped.'));
  };
  const handler: PoApiHandler = {
    async fetch(request) {
      const program = Effect.gen(function* () {
        if (closed || options.signal.aborted) return failure('Model sharing is stopped.', 503);
        const path = new URL(request.url).pathname;
        const settings = request.method === 'GET' && path === '/settings';
        const match = /^\/providers\/([^/]+)$/.exec(path);
        let editable = poApiCallerFrom(request.headers)?.locality === 'local';
        const authorize = options.authorizeOwner;
        if (authorize && (settings || (request.method === 'PUT' && match))) {
          editable = (yield* Effect.promise(() => authorize(request))) === true;
          if (!editable) return failure('Owner authorization required.', 403);
        }
        if (settings) {
          yield* refresh;
          return Response.json({
            editable,
            providers: options.runtime
              .getProviders()
              .filter(({ id }) => !id.startsWith('shared-'))
              .map(({ id }) => ({ id, shared: options.consent.shared(id) })),
            peers: yield* Effect.promise(options.peers),
          });
        }

        if (request.method === 'PUT' && match) {
          if (!editable) return failure('Change sharing on this computer.', 403);
          let provider: string;
          let body: unknown;
          try {
            provider = decodeURIComponent(match[1]!);
            const result = yield* Effect.exit(requestText(request, 1024, options.onNotice));
            if (Exit.isFailure(result)) return failure('A provider and {shared:boolean} are required.', 400);
            body = JSON.parse(result.value);
          } catch {
            return failure('A provider and {shared:boolean} are required.', 400);
          }
          if (!Check(SharingWriteSchema, body)) return failure('Expected {shared:boolean}.', 400);
          if (body.shared) yield* refresh;
          if (provider.startsWith('shared-') || !options.runtime.getProviders().some(({ id }) => id === provider))
            return failure('Unknown provider.', 404);
          if (body.shared && !options.runtime.hasConfiguredAuth(provider))
            return failure('Sign in to this provider first.', 409);
          const shared = body.shared;
          const saved = yield* Effect.exit(
            Effect.tryPromise({
              try: () => options.consent.set(provider, shared),
              catch: (error) => asGatewayError(error),
            }),
          );
          if (Exit.isFailure(saved)) {
            options.onNotice('Model sharing consent could not be saved. Sharing remains suspended.');
            return Response.json(
              { error: 'Could not save sharing. Sharing remains off.', code: 'consent_not_saved' },
              { status: 500 },
            );
          }
          return Response.json({ ok: true });
        }
        if (!((request.method === 'GET' && path === '/catalog') || (request.method === 'POST' && path === '/calls')))
          return failure('Not found.', 404);
        // Package dispatch strips its mount prefix. Restore the exact signed global path, never a caller-selected scope.
        const url = new URL(request.url);
        url.pathname = `${PREFIX}${path}`;
        let text = '';
        if (request.method === 'POST') {
          const result = yield* Effect.exit(requestText(request, MAX_REQUEST_BYTES, options.onNotice));
          if (Exit.isFailure(result)) return failure('Model request is too large, incomplete or expired.', 413);
          text = result.value;
        }
        const proofRequest = new Request(url, {
          method: request.method,
          headers: request.headers,
          body: request.method === 'POST' ? text : undefined,
          signal: request.signal,
        });
        const caller = yield* Effect.promise(() => options.hostRequests.verify(proofRequest, `${PREFIX}/`));
        if (!caller) return failure('Host proof was refused.', 401);
        if (path === '/catalog') {
          const headers = { 'cache-control': 'no-store' };
          const exit = yield* Effect.exit(catalog);
          if (Exit.isSuccess(exit)) return Response.json(exit.value, { headers });
          const cause = Cause.squash(exit.cause);
          if (cause instanceof Error) throw cause;
          throw new Error('The shared model catalog could not be read.', { cause });
        }
        let input: unknown;
        try {
          input = JSON.parse(text);
        } catch {
          return failure('Malformed model request.', 400);
        }
        const callSchema = apiContracts.http.find((route) => route.id === 'gateway.calls')!.body!.schema;
        if (!Check(callSchema, input)) return failure('Malformed model request.', 400);
        const call = input as {
          provider: string;
          model: string;
          context: { messages: unknown[] };
          options: Record<string, unknown>;
        };
        if (call.provider.startsWith('shared-') || !options.consent.shared(call.provider))
          return failure('This provider is not shared.', 403);
        yield* refresh;
        const allowedOptions = modelGatewayOptions(call.options);
        const admission = executor.admit({
          op: 'streamSimple',
          model: { provider: call.provider, id: call.model },
          context: call.context,
          options: allowedOptions,
        });
        if ('refusal' in admission) return failure(admission.refusal, 400);
        const reservation = executor.reserve(new TextEncoder().encode(text).length);
        if ('refusal' in reservation) return failure(reservation.refusal, 429);
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, request.signal, options.signal]);
        runs.set(controller, call.provider);
        const encoder = new TextEncoder();
        const startedAt = Date.now();
        let responseBytes = 0;
        let outcome: Exclude<GatewayCallOutcome, 'aborted'> = 'completed';
        let lastActivity = startedAt;
        const watchdog = Effect.gen(function* () {
          while (!signal.aborted) {
            const remaining = lastActivity + 120000 - Date.now();
            if (remaining <= 0) {
              controller.abort(new Error('The shared model stopped responding.'));
              return;
            }
            yield* Effect.sleep(remaining);
          }
        });
        const stream = new ReadableStream<Uint8Array>(
          {
            async start(output) {
              // Abort through the executor's signal, never interrupt its reservation before execute settles.
              const execution = Effect.scoped(
                Effect.gen(function* () {
                  yield* Effect.forkScoped(watchdog);
                  yield* Effect.uninterruptible(
                    Effect.promise(() =>
                      executor.execute(admission, {
                        signal,
                        trustedOptions: {
                          cwd: options.homeDirectory,
                          sessionId: JSON.stringify([caller.hostId, allowedOptions.sessionId ?? crypto.randomUUID()]),
                        },
                        authorize() {
                          if (!options.consent.shared(call.provider)) throw new Error('This provider is not shared.');
                        },
                        emit(event) {
                          const bytes = encoder.encode(`${JSON.stringify(event)}\n`);
                          if (signal.aborted)
                            throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
                          responseBytes += bytes.byteLength;
                          if (responseBytes > 32 * 1024 * 1024)
                            throw new Error('The shared model answer is too large.');
                          if (event.type === 'error' || event.type === 'gateway_error') outcome = 'error';
                          if (bytes.byteLength > MAX_BUFFER_BYTES || (output.desiredSize ?? 0) < bytes.byteLength)
                            throw new Error('The shared model consumer is too slow.');
                          lastActivity = Date.now();
                          output.enqueue(bytes);
                        },
                      }),
                    ),
                  );
                }),
              );
              try {
                await invoke(options.invocation, execution);
                if (signal.aborted) output.error(signal.reason);
                else output.close();
              } catch (error) {
                outcome = 'error';
                output.error(error);
              } finally {
                runs.delete(controller);
                reservation.release();
                options.onCall?.({
                  hostId: caller.hostId,
                  provider: call.provider,
                  model: call.model,
                  bytes: responseBytes,
                  durationMs: Date.now() - startedAt,
                  outcome: signal.aborted ? 'aborted' : outcome,
                });
              }
            },
            cancel() {
              controller.abort(new Error('The consumer cancelled the model call.'));
            },
          },
          { highWaterMark: MAX_BUFFER_BYTES, size: (chunk) => chunk.byteLength },
        );
        return new Response(stream, {
          headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
        });
      });
      const exit = await options.invocation.runExit(program, {
        signal: AbortSignal.any([request.signal, options.signal]),
      });
      if (Exit.isSuccess(exit)) return exit.value;
      if (Cause.hasInterruptsOnly(exit.cause)) return failure('Model sharing is stopped.', 503);
      const error = Cause.squash(exit.cause);
      if (error instanceof Error) throw error;
      throw new Error('Gateway request failed.', { cause: error });
    },
    close,
  };
  return {
    handler,
    abortProvider,
    catalog: () => invoke(options.invocation, catalog, options.signal),
    close,
  };
}
