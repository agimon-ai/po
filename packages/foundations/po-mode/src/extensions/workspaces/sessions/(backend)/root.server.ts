import { PO_CLIENT_METADATA_HEADER, poClientMetadataFrom } from '@agimon-ai/po-core/clientMetadata';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { defineRoot, defineService, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PoProtocolError } from '@agimon-ai/po-core/protocol';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { getSessionModeLifecycle, PO_TRANSACTION_FACTORY_CONTRACT } from '@agimon-ai/po-core/serverTransaction';
import { Cause, Effect, Exit, Layer, Semaphore } from 'effect';
import { Check } from 'typebox/value';

import { ModeOperationError } from '../../../../dataTypes/ModeOperationError';
import { ModePickSchema } from '../../../../schemas/apiContracts';
import { MODE_ERROR_CODE, PO_MODE_CATALOG_CONTRACT, PO_MODE_ENTRY_TYPE } from '../../../../schemas/mode';
import { createModeCatalogHost } from '../../../../services/catalog';
import { headlessModeCommand } from '../../../../services/headlessCommand';
import { publishModeLatentOffers } from '../../../../services/latentOffers';
import { requestModeSwitch } from '../../../../services/modeDefinition';
import { acceptsModeSelection, projectModes, restoreModeSelection } from '../../../../services/projection';
import { ModeServerRuntime, type ModeServerScope } from './_lib/serverScope';

const API_REQUESTER_SOURCE = '@agimon-ai/po/mode-catalog/api';
const ACTION_ERROR_STATUS: Record<string, number> = {
  [MODE_ERROR_CODE.modeNotFound]: 404,
  [MODE_ERROR_CODE.staleRegistration]: 404,
  [MODE_ERROR_CODE.invalidArguments]: 400,
  [MODE_ERROR_CODE.actionNotFound]: 409,
  [MODE_ERROR_CODE.actionDisabled]: 409,
  [MODE_ERROR_CODE.modeBusy]: 409,
  [MODE_ERROR_CODE.unsupportedContext]: 409,
  [MODE_ERROR_CODE.actionAborted]: 409,
  [MODE_ERROR_CODE.actionTimeout]: 504,
};
const INTERNAL_ERROR_STATUS = 500;
const buildRuntime = Effect.gen(function* () {
  const agent = yield* PoHeadlessHost;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const invocation = yield* PoInvocation;
  const t = (key: string, fallback: string) =>
    scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback) ?? fallback;
  const lifecycle = getSessionModeLifecycle(scope);
  const factory = yield* Effect.serviceOption(PO_TRANSACTION_FACTORY_CONTRACT);
  if (factory._tag === 'None') throw new Error('Mode transaction factory unavailable.');
  const serving = () => lifecycle.active() && lifecycle.started;
  const publication = yield* Semaphore.make(1);
  const project = Effect.gen(function* () {
    if (!serving() || lifecycle.suppressProjectionWrites) return;
    const projection = projectModes(catalog.getSnapshot(), 'headless');
    const key = JSON.stringify(projection.modes);
    if (key === lifecycle.lastPublishedKey) return;
    yield* Effect.promise(() => agent.context.session.appendCustomEntry(PO_MODE_ENTRY_TYPE, projection));
    lifecycle.published(key);
  }).pipe(Effect.uninterruptible, publication.withPermits(1));
  const publish = async (): Promise<void> => {
    if (!serving() || lifecycle.suppressProjectionWrites) return;
    const exit = await invocation.runExit(project);
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) throw Cause.squash(exit.cause);
  };
  lifecycle.onPublish(publish);
  const catalog = createModeCatalogHost({
    cellFactory: factory.value,
    runExit: invocation.runExit.bind(invocation),
    lifecycle,
    sessionKind: 'headless',
    async flushProjection() {
      await publish();
      if (
        !serving() ||
        lifecycle.suppressProjectionWrites ||
        lifecycle.lastPublishedKey !== JSON.stringify(projectModes(catalog.getSnapshot(), 'headless').modes)
      )
        throw new Error('Mode projection was not confirmed.');
    },
    context: { sessionManager: { getSessionId: () => agent.context.sessionId } },
    async routeInvocation(_request, _source, invoke) {
      const operation = Effect.gen(function* () {
        agent.assertActive();
        const response = yield* Effect.tryPromise({
          try: () => invoke(),
          catch: (cause) => new ModeOperationError({ cause }),
        }).pipe(
          Effect.catch(({ cause }) => (cause instanceof PoProtocolError ? Effect.fail(cause) : Effect.die(cause))),
        );
        yield* project;
        return response;
      });
      const exit = await invocation.runExit(operation);
      // Publish only the settled outcome. A tracer defect must not stop or replace a mode action.
      void invocation.runExit(
        Effect.void.pipe(
          Effect.withSpan(
            'po_mode.action',
            { attributes: { outcome: Exit.isSuccess(exit) ? 'success' : 'failure' } },
            { captureStackTrace: false },
          ),
        ),
      );
      if (Exit.isSuccess(exit)) return exit.value;
      const [reason] = exit.cause.reasons;
      if (exit.cause.reasons.length === 1 && reason && Cause.isFailReason(reason)) throw reason.error;
      if (Cause.hasInterruptsOnly(exit.cause))
        throw new PoProtocolError({ code: MODE_ERROR_CODE.actionAborted, message: 'Mode action was aborted.' });
      throw new Error('The mode action could not be completed.');
    },
  });
  const contributions: ModeServerScope = {
    catalog,
    api: {
      basePath: 'modes',
      start: () => ({
        async fetch(request: Request, _member, transport) {
          const path = new URL(request.url).pathname;
          if (path === '/action' || path === '/pick') {
            if (request.method !== 'POST')
              return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'POST' } });
            if (!serving()) return Response.json({ error: 'Modes not started' }, { status: 503 });
            const body: unknown = await request.json().catch(() => undefined);
            const pick = path === '/pick' && Check(ModePickSchema, body) ? body : undefined;
            if (path === '/pick' && !pick) return Response.json({ error: 'Invalid mode selection' }, { status: 400 });
            const { mode, action } = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
            if (typeof mode !== 'string' || typeof action !== 'string' || mode.length > 200 || action.length > 200)
              return Response.json({ error: 'Expected { mode, action } strings.' }, { status: 400 });
            const record = catalog.list().find(({ descriptor }) => descriptor.id === mode);
            if (!record) return Response.json({ error: 'Mode is unavailable.' }, { status: 404 });
            const metadata = poClientMetadataFrom({ header: request.headers.get(PO_CLIENT_METADATA_HEADER) });
            try {
              // Arguments stay empty: a switch only flips actions that need no input (see `needsInput`).
              const invoke = (signal?: AbortSignal, actionId = action) =>
                catalog.invoke(
                  {
                    operationId: crypto.randomUUID(),
                    mode: {
                      source: record.descriptor.source,
                      id: record.descriptor.id,
                      ownerGeneration: record.ownerGeneration,
                      registrationId: record.registrationId,
                    },
                    actionId,
                    arguments: {},
                  },
                  API_REQUESTER_SOURCE,
                  signal,
                  // Metadata only selects a connection. Only the authenticated host can supply its registration.
                  metadata.status === 'ok' ? metadata.metadata : undefined,
                  metadata.status === 'ok' ? transport?.resolveMediaRegistration?.(metadata.metadata) : undefined,
                );
              if (pick) {
                const coordinator = agent.context.session.settingsSwitch;
                if (!coordinator?.withModePick)
                  return Response.json({ error: 'Switching unavailable' }, { status: 503 });
                const enabled = action === 'activate';
                let response: Response | undefined;
                await coordinator.withModePick(
                  {
                    id: mode,
                    enabled,
                    requestId: pick.requestId,
                    onAdmission({ id, status, disposition, winners }) {
                      response = Response.json({ id, status, disposition, winners });
                    },
                  },
                  async () => {
                    request.signal.throwIfAborted();
                    const bindings = record.descriptor.actions.filter(
                      (entry) =>
                        (entry.transition ?? entry.id) === action &&
                        entry.contexts.includes('headless') &&
                        !entry.parameters.some((parameter) => parameter.required),
                    );
                    const binding = bindings[0];
                    const resolve = () => {
                      const current = catalog.list().find((item) => item.registrationId === record.registrationId);
                      if (!serving() || !current)
                        throw new PoProtocolError({
                          code: MODE_ERROR_CODE.staleRegistration,
                          message: 'Mode registration is stale.',
                        });
                      const available = current.state.actions.find((item) => item.id === binding?.id);
                      return coordinator.routeMode?.({
                        id: mode,
                        enabled,
                        active: current.state.activation === 'active',
                        supported: bindings.length === 1 && !!available,
                        available: available?.enabled === true,
                      });
                    };
                    const validate = () => {
                      const route = resolve();
                      if (!route || route === 'unavailable') throw new Error('Mode is unavailable.');
                      return route;
                    };
                    const effects = {
                      invoke: () => invoke(request.signal, binding!.id),
                      inverse: () =>
                        requestModeSwitch(
                          agent,
                          mode,
                          enabled,
                          () => invoke(undefined, binding!.id),
                          () => {
                            validate();
                          },
                        ),
                    };
                    await effects[validate()]();
                  },
                );
                return (
                  response ?? Response.json({ error: 'Mode does not support coordinated switching.' }, { status: 409 })
                );
              }
              const result = await invoke(request.signal);
              if (result.switchId)
                return Response.json({
                  ...projectModes(catalog.getSnapshot(), 'headless', t),
                  status: 'accepted',
                  id: result.switchId,
                });
            } catch (error) {
              const status =
                error instanceof PoProtocolError
                  ? (ACTION_ERROR_STATUS[error.code] ?? INTERNAL_ERROR_STATUS)
                  : INTERNAL_ERROR_STATUS;
              return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status });
            }
            return Response.json(projectModes(catalog.getSnapshot(), 'headless', t));
          }
          if (path !== '/current') return Response.json({ error: 'Not found' }, { status: 404 });
          if (request.method !== 'GET')
            return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET' } });
          if (!serving()) return Response.json({ error: 'Modes not started' }, { status: 503 });
          return Response.json(projectModes(catalog.getSnapshot(), 'headless', t));
        },
        close() {},
      }),
    },
    command: headlessModeCommand(catalog, scope),
    hooks: [
      {
        event: 'session_shutdown' as const,
        async handle() {
          lifecycle.stop();
          await invocation.runExit(publication.withPermits(1)(Effect.void));
        },
      },
      {
        event: 'session_start' as const,
        async handle() {
          if (!lifecycle.active() || lifecycle.started) return;
          const snapshot = await agent.context.session.customSnapshot?.(PO_MODE_ENTRY_TYPE, {
            schemaId: 'po-modes:selection:v1',
            accepts: acceptsModeSelection,
          });
          const values = snapshot?.available && snapshot.entry ? restoreModeSelection([snapshot.entry]) : undefined;
          if (values) await agent.changeSelection({ axis: 'state', key: 'mode', values });
          lifecycle.start();
          await publish();
        },
      },
    ],
  };
  yield* Effect.addFinalizer(() => publication.withPermits(1)(Effect.sync(() => catalog.dispose())));
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      catalog.subscribe(() => {
        void publish().catch(async (error) => {
          if (!lifecycle.active()) return;
          await agent.context.client.notify({
            // no-untranslated-surface-copy: ignore - English fallback for the localized body below.
            body: `Mode projection failed: ${String(error)}`,
            localization: {
              body: {
                key: 'mode.notification.projectionFailed',
                fallback: 'Mode projection failed: {error}',
                vars: { error: String(error) },
              },
            },
            level: 'error',
          });
        });
      }),
    ),
    (unsubscribe) => Effect.sync(unsubscribe),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() => agent.subscribeSelection(publish)),
    (unsubscribe) => Effect.sync(unsubscribe),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() => publishModeLatentOffers(scope, () => catalog.list())),
    (stop) => Effect.sync(stop),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      lifecycle.release();
    }),
  );
  return contributions;
});

/** The runtime and the catalog contract it publishes, built together so both share one catalog. */
const runtimeLayer = Layer.effect(ModeServerRuntime, buildRuntime);
const catalogLayer = defineService(
  PO_MODE_CATALOG_CONTRACT,
  Effect.map(ModeServerRuntime, (runtime) => runtime.catalog),
);

const services = [Layer.provideMerge(catalogLayer, runtimeLayer)] as const;

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-mode/session',
  exclusive: false,
  inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT],
  services,
});
