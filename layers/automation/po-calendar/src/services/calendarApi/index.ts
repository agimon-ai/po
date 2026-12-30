import { PO_API_CALLER_FEDERATION_HEADER, poApiCallerFrom } from '@agimon-ai/po-core/packageApi';
import type { PoApi, PoFederationCaller, PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';

import { CalendarRequestError } from '../../dataTypes/calendarScopeErrors';
import { routes } from '../../types/apiRoutes';
import { createCalendarFederation } from '../calendarFederation';
import type { CalendarHostPair } from '../calendarHostPair';
import type { CalendarScope } from '../calendarScope/type';
import type { CalendarStore } from '../calendarStore/type';

const MAX_BODY_BYTES = 64 * 1024;
export function createCalendarApi(
  scope: CalendarScope,
  onError: (error: unknown) => void,
  scopeForEvent: (id: string) => CalendarScope | Promise<CalendarScope> = () => scope,
  store?: CalendarStore,
  federationScope?: (owner: CalendarScope['owner']) => CalendarScope,
  member?: (caller: PoFederationCaller) => Promise<boolean>,
  hostPair?: CalendarHostPair,
  scopeForMember?: (member: PoSessionStarter) => CalendarScope,
  readEvent: CalendarStore['get'] | undefined = store?.get.bind(store),
): PoApi {
  return {
    basePath: 'calendar',
    start() {
      const app = new Hono<{ Bindings: { admittedMember?: PoSessionStarter } }>();
      app.onError((error, context) => {
        if (error instanceof CalendarRequestError) return context.json({ error: error.message }, error.status);
        onError(error);
        return context.json(
          {
            error:
              'Calendar could not complete this request. Saved events are unchanged unless the write already completed.',
          },
          500,
        );
      });
      app.use(
        '*',
        bodyLimit({
          maxSize: MAX_BODY_BYTES,
          onError: (context) => context.json({ error: 'Calendar request is too large.' }, 413),
        }),
      );
      const json = async (request: Request): Promise<unknown> => {
        const text = await request.text();
        if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES)
          throw new CalendarRequestError({ message: 'Calendar request is too large.', status: 400 });
        try {
          return JSON.parse(text);
        } catch {
          throw new CalendarRequestError({ message: 'Calendar request must be JSON.', status: 400 });
        }
      };
      app.use('*', async (context, next) => {
        const caller = poApiCallerFrom(context.req.raw.headers);
        if (!context.req.raw.headers.has(PO_API_CALLER_FEDERATION_HEADER)) {
          if (member) throw new CalendarRequestError({ message: 'A verified member caller is required.', status: 403 });
          return next();
        }
        if (!caller?.principal || !caller.org || !caller.device)
          throw new CalendarRequestError({ message: 'A verified federation caller is required.', status: 403 });
        if (!store)
          throw new CalendarRequestError({ message: 'Calendar federation is unavailable on this mount.', status: 409 });
        // The one route a host pair sender may use: fixed path, POST only, sender and grant stamped by the host.
        const pair = /^\/host-pair\/(list|get|update|action)$/.exec(context.req.path);
        if (pair) {
          if (!hostPair || context.req.method !== 'POST' || !caller.via)
            throw new CalendarRequestError({ message: 'Calendar host pair is unavailable.', status: 403 });
          return context.body(
            JSON.stringify(
              await hostPair.handle(
                { principal: caller.principal, hostId: caller.via.callingHostId, grantId: caller.via.grantId },
                pair[1]!,
                await json(context.req.raw),
              ),
            ),
            200,
            { 'Content-Type': 'application/json' },
          );
        }
        const verifiedMember = member ? await member(caller as PoFederationCaller) : false;
        if (member && !verifiedMember)
          throw new CalendarRequestError({ message: 'Current organization membership is required.', status: 403 });
        const path = context.req.path;
        if (path === '/targets' && context.req.method === 'GET' && verifiedMember) {
          const owner = {
            level: 'global' as const,
            principal: caller.principal,
          };
          const selected = federationScope?.(owner);
          if (!selected)
            throw new CalendarRequestError({ message: 'Calendar member scope is unavailable.', status: 403 });
          return context.json({ owner, ...(await selected.targets()) });
        }
        const match = /^\/events(?:\/([^/]+)(?:\/(history|action|pause|resume|run-now|ask))?)?$/.exec(path);
        if (!match) throw new CalendarRequestError({ message: 'Unsupported calendar federation route.', status: 403 });
        const id = match[1] && decodeURIComponent(match[1]);
        const method = context.req.method;
        const operation = !id
          ? method === 'GET'
            ? 'list'
            : method === 'POST'
              ? 'create'
              : undefined
          : match[2] === 'ask' && method === 'POST' && verifiedMember
            ? 'ask'
            : ((['pause', 'resume', 'run-now'].includes(match[2] ?? '') && method === 'POST') ||
                  (!match[2] && method === 'DELETE')) &&
                verifiedMember
              ? 'action'
              : match[2] === 'history' && method === 'GET'
                ? 'history'
                : match[2] === 'action' && method === 'POST'
                  ? 'action'
                  : !match[2] && method === 'GET'
                    ? 'get'
                    : !match[2] && method === 'PATCH'
                      ? 'update'
                      : undefined;
        if (!operation)
          throw new CalendarRequestError({ message: 'Unsupported calendar federation route.', status: 403 });
        const shorthand = verifiedMember && operation === 'action' && match[2] !== 'action';
        const body = method === 'GET' || shorthand ? {} : await json(context.req.raw);
        const record =
          body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
        const query = context.req.query();
        const filters = Object.fromEntries(
          ['status', 'workspace', 'kind', 'q', 'limit']
            .filter((key) => query[key] !== undefined)
            .map((key) => [key, key === 'limit' ? Number(query[key]) : query[key]]),
        );
        const input =
          operation === 'list'
            ? { ...query, filters }
            : operation === 'update'
              ? (() => {
                  const { expectedRevision, ...patch } = record;
                  return {
                    id,
                    patch,
                    destinationHostId: record.destinationHostId,
                    expectedRevision,
                  };
                })()
              : operation === 'history' || operation === 'get'
                ? { id, cursor: query.cursor }
                : {
                    ...record,
                    ...(id ? { id } : {}),
                    ...(shorthand ? { action: method === 'DELETE' ? 'cancel' : match[2] } : {}),
                  };
        const federation = createCalendarFederation({
          store,
          forOwner: federationScope ?? (() => scope),
          member: verifiedMember,
        });
        const result = await federation.handle(operation, scope.owner, input, {
          principal: caller.principal,
          org: caller.org,
          device: caller.device,
          ...(caller.via ? { via: caller.via } : {}),
        });
        return context.body(JSON.stringify(result), operation === 'create' ? 201 : 200, {
          'Content-Type': 'application/json',
        });
      });
      app.get('/events/:id', async (context) => {
        const id = context.req.param('id');
        if (!readEvent) throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
        await scope.history(id);
        const event = await readEvent(id);
        if (!event) throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
        return context.json(event);
      });
      app.post('/events/:id/action', async (context) => {
        const body = (await json(context.req.raw)) as { action?: string };
        if (!['pause', 'resume', 'cancel', 'run-now'].includes(body?.action ?? ''))
          throw new CalendarRequestError({ message: 'Invalid calendar action.', status: 400 });
        const caller = poApiCallerFrom(context.req.raw.headers) ?? null;
        return context.json(
          await (
            await scopeForEvent(context.req.param('id'))
          ).action(
            context.req.param('id'),
            body.action as 'pause' | 'resume' | 'cancel' | 'run-now',
            undefined,
            caller,
          ),
        );
      });
      app.post('/claim', async (context) => {
        if (!store || poApiCallerFrom(context.req.raw.headers)?.locality !== 'local' || scope.owner.level !== 'global')
          throw new CalendarRequestError({ message: 'Only a local owner may claim calendar events.', status: 403 });
        const principal = (await json(context.req.raw)) as {
          issuer?: unknown;
          subject?: unknown;
        };
        if (
          typeof principal?.issuer !== 'string' ||
          typeof principal.subject !== 'string' ||
          !principal.issuer ||
          !principal.subject
        )
          throw new CalendarRequestError({ message: 'A principal is required.', status: 400 });
        await store.claimGlobals({ issuer: principal.issuer, subject: principal.subject }, true);
        return context.json({ claimed: true });
      });
      app.get(routes.list.path, async (context) => {
        const { status, workspace, kind, q, limit } = context.req.query();
        return context.json(
          await scope.list(
            Number(context.req.query('from')),
            Number(context.req.query('to')),
            context.req.query('cursor'),
            context.req.query('tz'),
            Object.fromEntries(
              Object.entries({
                status,
                workspace,
                kind,
                q,
                limit: limit && Number(limit),
              }).filter(([, value]) => value !== undefined && value !== ''),
            ),
          ),
        );
      });
      app.get(routes.targets.path, async (context) => context.json({ owner: scope.owner, ...(await scope.targets()) }));
      app.post(routes.create.path, async (context) => {
        const caller = poApiCallerFrom(context.req.raw.headers) ?? null;
        return context.json(
          await ((context.env?.admittedMember && scopeForMember?.(context.env.admittedMember)) || scope).create(
            await json(context.req.raw),
            caller,
          ),
          201,
        );
      });
      app.patch(routes.update.path, async (context) => {
        const id = context.req.param('id');
        const body = await json(context.req.raw);
        const caller = poApiCallerFrom(context.req.raw.headers) ?? null;
        const admitted = context.env?.admittedMember && scopeForMember?.(context.env.admittedMember);
        if (admitted && body && typeof body === 'object' && !Array.isArray(body) && 'expectedRevision' in body) {
          const { expectedRevision, ...patch } = body;
          if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
            throw new CalendarRequestError({ message: 'expectedRevision must be a positive integer.', status: 400 });
          return context.json(await admitted.update(id, patch, expectedRevision, caller));
        }
        return context.json(await (admitted || (await scopeForEvent(id))).update(id, body, undefined, caller));
      });
      app.delete(routes.cancel.path, async (context) =>
        context.json(
          await (
            await scopeForEvent(context.req.param('id'))
          ).action(context.req.param('id'), 'cancel', undefined, poApiCallerFrom(context.req.raw.headers) ?? null),
        ),
      );
      app.post(routes.pause.path, async (context) =>
        context.json(
          await (
            await scopeForEvent(context.req.param('id'))
          ).action(context.req.param('id'), 'pause', undefined, poApiCallerFrom(context.req.raw.headers) ?? null),
        ),
      );
      app.post(routes.resume.path, async (context) =>
        context.json(
          await (
            await scopeForEvent(context.req.param('id'))
          ).action(context.req.param('id'), 'resume', undefined, poApiCallerFrom(context.req.raw.headers) ?? null),
        ),
      );
      app.post(routes.runNow.path, async (context) =>
        context.json(
          await (
            await scopeForEvent(context.req.param('id'))
          ).action(context.req.param('id'), 'run-now', undefined, poApiCallerFrom(context.req.raw.headers) ?? null),
        ),
      );
      app.post(routes.ask.path, async (context) =>
        context.json(
          await (
            await scopeForEvent(context.req.param('id'))
          ).ask(context.req.param('id'), await json(context.req.raw)),
          201,
        ),
      );
      app.get(routes.history.path, async (context) =>
        context.json(await scope.history(context.req.param('id'), context.req.query('cursor'))),
      );
      return { fetch: (request, admittedMember) => app.fetch(request, { admittedMember }), close: () => undefined };
    },
  };
}
