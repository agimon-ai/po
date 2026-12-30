import type { PoApi } from '@agimon-ai/po-core/packageApi';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { validatedTraceContext } from '@agimon-ai/po-core/serverTelemetry';
import { Cause, Effect, Exit } from 'effect';

import { BadRequest } from '../../dataTypes/environmentSettingsApiErrors';
import { EnvironmentError, type EnvironmentErrorKind } from '../../dataTypes/environmentStoreErrors';
import type { EnvironmentSettings } from '../../types/environmentSettings';
import { createEnvironmentGrants } from '../environmentGrants';
import type { EnvironmentStore } from '../environmentStore';

const NO_STORE = { 'cache-control': 'no-store' };
const UNAVAILABLE = 'Environments could not be read. Try again.';
const MAX_BODY = 4096;
const ITEM = /^\/(profiles|grants|settings|variables)\/([^/]{1,512})$/u;
const STATUS: Record<EnvironmentErrorKind, number> = {
  invalid: 400,
  'not-found': 404,
  conflict: 409,
  refused: 422,
  unavailable: 503,
};
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...NO_STORE, ...headers } });

export type EnvironmentSettingsSource = EnvironmentStore;

function settingsOf(snapshot: Awaited<ReturnType<EnvironmentSettingsSource['snapshot']>>): EnvironmentSettings {
  return {
    revision: snapshot.revision,
    defaultId: snapshot.default.id,
    profiles: snapshot.profiles.map(({ id, key, label }) => ({ id, key, label })),
  };
}

/** A strict JSON object with exactly the allowed fields; anything else is a 400 before the store is touched. */
async function body(
  request: Request,
  fields: readonly string[],
  hint: string,
  limit = MAX_BODY,
): Promise<Record<string, unknown>> {
  const text = await request.text();
  let value: unknown;
  try {
    if (text.length > limit) throw new BadRequest(hint);
    value = JSON.parse(text);
  } catch {
    throw new BadRequest(hint);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new BadRequest(hint);
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== fields.length || !fields.every((field) => keys.includes(field))) throw new BadRequest(hint);
  return record;
}

function routeOf(path: string): { name: string; allowed: string; id?: string } | undefined {
  if (path === '/') return { name: 'settings', allowed: 'GET' };
  if (path === '/profiles') return { name: 'profiles', allowed: 'POST' };
  if (path === '/default') return { name: 'default', allowed: 'PUT' };
  if (path === '/grants') return { name: 'grants', allowed: 'GET' };
  if (path === '/settings') return { name: 'declarations', allowed: 'GET' };
  const match = ITEM.exec(path);
  if (match) {
    let id: string;
    try {
      id = decodeURIComponent(match[2]!);
    } catch {
      return undefined;
    }
    if (match[1] === 'variables') return { name: 'variables', allowed: 'GET, PUT', id };
    if (match[1] === 'grants') return { name: 'grant', allowed: 'DELETE', id };
    if (match[1] === 'settings') return { name: 'setting', allowed: 'GET, PUT, DELETE', id };
    if (match[2]!.length <= 128) return { name: 'profile', allowed: 'PATCH, DELETE', id };
  }
  return undefined;
}

function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new BadRequest('Send a valid expectedRevision.');
  return value;
}

async function setting(store: EnvironmentStore, profileId: string, request: Request, signal: AbortSignal) {
  const { settings } = store;
  if (request.method === 'GET') {
    if (!(await store.snapshot(signal)).profiles.some((profile) => profile.id === profileId))
      throw new EnvironmentError('not-found', 'Environment not found.');
    const entries = [];
    for (const declaration of settings.list()) {
      const { caller, key } = declaration;
      entries.push({ ...declaration, ...(await settings.read({ profileId, caller, key })) });
    }
    return json({ settings: entries });
  }
  const fields = ['caller', 'key', 'expectedRevision'];
  if (request.method === 'PUT') fields.push('value');
  const { caller, key, value, expectedRevision } = await body(request, fields, 'Send ' + fields.join(', ') + '.');
  if (typeof caller !== 'string' || typeof key !== 'string' || !caller || !key)
    throw new BadRequest('Send a caller and key.');
  if (value !== undefined && typeof value !== 'boolean' && typeof value !== 'number' && typeof value !== 'string')
    throw new BadRequest('Send a setting value.');
  return json(await settings.write({ profileId, caller, key }, revision(expectedRevision), value));
}

/** Global Settings only. Host authentication owns access; the panel sends changes through step-up. */
export function createEnvironmentSettingsApi(
  source: () => EnvironmentSettingsSource | undefined,
  invocation: typeof PoInvocation.Service,
  owner?: AbortSignal,
): PoApi {
  return {
    basePath: 'environment',
    start(context) {
      const lifetime = new AbortController();
      return {
        async fetch(request) {
          const store = context.scope === 'host' ? source() : undefined;
          if (!store) return json({ error: 'Not found.' }, 404);
          const route = routeOf(new URL(request.url).pathname);
          if (!route) return json({ error: 'Not found.' }, 404);
          if (!route.allowed.split(', ').includes(request.method))
            return json({ error: 'Method not allowed.' }, 405, { allow: route.allowed });
          const signal = AbortSignal.any([lifetime.signal, request.signal, ...(owner ? [owner] : [])]);
          const dispatch = async () => {
            if (route.name === 'settings') return json(settingsOf(await store.snapshot(signal)));
            if (route.name === 'declarations') return json({ declarations: store.settings.list() });
            if (route.name === 'setting') return setting(store, route.id!, request, signal);
            if (route.name === 'variables') {
              if (request.method === 'GET') return json(await store.viewVariables(route.id!));
              const input = await body(
                request,
                ['variables', 'expectedRevision'],
                'Send variables and expectedRevision.',
                512 * 1024,
              );
              return json(
                await store.writeVariables(route.id!, revision(input.expectedRevision), input.variables, signal),
              );
            }
            if (route.name === 'grants')
              return json({ grants: await createEnvironmentGrants(store).list(await store.hostIdentity()) });
            if (route.name === 'grant') {
              const input = await body(request, ['expectedRevision'], 'Send {"expectedRevision"}.');
              return json(
                await createEnvironmentGrants(store).revoke(
                  route.id!,
                  revision(input.expectedRevision),
                  await store.hostIdentity(),
                ),
              );
            }
            if (route.name === 'profiles') {
              const input = await body(
                request,
                ['key', 'label', 'expectedRevision'],
                'Send {"key", "label", "expectedRevision"}.',
              );
              return json(
                settingsOf(
                  await store.createProfile(
                    { key: input.key, label: input.label, expectedRevision: input.expectedRevision },
                    signal,
                  ),
                ),
              );
            }
            if (route.name === 'default') {
              const input = await body(
                request,
                ['profileId', 'expectedRevision'],
                'Send {"profileId", "expectedRevision"}.',
              );
              if (typeof input.profileId !== 'string') throw new BadRequest('profileId must be a string.');
              return json(settingsOf(await store.setDefault(input.profileId, input.expectedRevision, signal)));
            }
            if (request.method === 'DELETE') {
              const input = await body(request, ['expectedRevision'], 'Send {"expectedRevision"}.');
              return json(settingsOf(await store.deleteProfile(route.id!, input.expectedRevision, signal)));
            }
            const input = await body(request, ['label', 'expectedRevision'], 'Send {"label", "expectedRevision"}.');
            return json(
              settingsOf(
                await store.updateProfile(
                  route.id!,
                  { label: input.label, expectedRevision: input.expectedRevision },
                  signal,
                ),
              ),
            );
          };
          // Observe the original transaction settlement, but keep the response and errors outside the span.
          let settlement: Exit.Exit<Response, EnvironmentError | BadRequest> | undefined;
          const operation = Effect.gen(function* () {
            if (signal.aborted) return;
            settlement = yield* Effect.exit(
              Effect.tryPromise({
                try: dispatch,
                catch(error) {
                  if (error instanceof EnvironmentError || error instanceof BadRequest) return error;
                  if (error instanceof Error) {
                    switch (error.message) {
                      case 'Environment grant changed.':
                      case 'Setting changed. Reload before saving.':
                        return new EnvironmentError('conflict', error.message);
                      case 'Setting not declared.':
                        return new EnvironmentError('not-found', error.message);
                      case 'Invalid environment setting.':
                        return new BadRequest(error.message);
                    }
                  }
                  throw new Error('Environment Settings action failed.');
                },
              }),
            );
            yield* Effect.annotateCurrentSpan('outcome', Exit.isSuccess(settlement) ? 'ok' : 'failed');
          }).pipe(
            Effect.withSpan(
              'environment.settings',
              { attributes: { operation: route.name } },
              { captureStackTrace: false },
            ),
          );
          signal.throwIfAborted();
          const exit = await invocation.runExit(
            request.method === 'GET' ? operation : Effect.uninterruptible(operation),
            {
              signal,
              parent: validatedTraceContext(request.headers.get('traceparent')),
            },
          );
          if (Exit.isSuccess(exit) && settlement && Exit.isSuccess(settlement)) return settlement.value;
          signal.throwIfAborted();
          if (Exit.isSuccess(exit) && settlement && Exit.isFailure(settlement)) {
            const [reason] = settlement.cause.reasons;
            if (settlement.cause.reasons.length === 1 && reason && Cause.isFailReason(reason)) {
              const error = reason.error;
              if (error instanceof BadRequest) return json({ error: error.message }, 400);
              if (error instanceof EnvironmentError && error.kind !== 'unavailable')
                return json({ error: error.message }, STATUS[error.kind]);
            }
          }
          return json({ error: UNAVAILABLE }, 503);
        },
        close: () => lifetime.abort(),
      };
    },
  };
}
