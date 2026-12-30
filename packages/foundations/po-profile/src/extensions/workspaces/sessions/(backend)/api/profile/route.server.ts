import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect, Exit } from 'effect';

import { PersonLookupUnavailable } from '../../../../../../dataTypes/profileRouteErrors';
import { PERSON_PROFILE_CONTRACT } from '../../../../../../services/personProfile';
import { validateProfileAvatar } from '../../../../../../services/profileCreation';
import { participantIds } from '../../_lib/personContext';
import { listSessionProfiles, selectSessionProfile } from '../../_lib/profileApi';
import sessionRoot from '../../root.server';

export default defineRoute(
  Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const {
      agent,
      host,
      scope: serverScope,
      path: filePath,
      fs,
      state,
      runtime,
      signal,
      sources,
      profileScope,
    } = yield* sessionRoot.tag;
    return {
      basePath: 'profile',
      start: () => ({
        async fetch(request: Request) {
          const path = new URL(request.url).pathname;
          // A participant's name, or with /avatar their picture: the web shows hosted senders by these, not the journal.
          const personPath = /^\/person\/([^/]+)(\/avatar)?$/.exec(path);
          if (personPath) {
            if (request.method !== 'GET')
              return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET' } });
            const notFound = () =>
              Response.json(
                { error: 'Not found' },
                {
                  status: 404,
                  headers: { 'Cache-Control': 'private, no-store' },
                },
              );
            const id = personPath[1]!;
            const avatarPath = personPath[2] !== undefined;
            const service = serverScope.resolve(PERSON_PROFILE_CONTRACT);
            if (!/^u-[a-f0-9]{12,64}$/.test(id) || !service || !host.context.sessionId) return notFound();
            const exit = await invocation.runExit(
              Effect.gen(function* () {
                const operation = Effect.gen(function* () {
                  const result = yield* Effect.exit(
                    Effect.tryPromise({
                      try: async () => {
                        let trusted = (await service.read(host.context.startedBy)).id === id;
                        if (!trusted) {
                          for await (const participant of participantIds(
                            agent.context.session,
                            host.context.sessionId,
                          )) {
                            if (participant === id) {
                              trusted = true;
                              break;
                            }
                          }
                        }
                        if (!trusted) return notFound();
                        const profile = await service.findById(id, avatarPath);
                        if (!avatarPath)
                          return profile?.name
                            ? Response.json(
                                { name: profile.name },
                                { headers: { 'Cache-Control': 'private, no-store' } },
                              )
                            : notFound();
                        if (!profile?.avatar) return notFound();
                        const avatar = validateProfileAvatar(profile.avatar);
                        return new Response(new Uint8Array(avatar.bytes), {
                          headers: {
                            'Content-Type': avatar.dataUrl.slice(5, avatar.dataUrl.indexOf(';')),
                            'Cache-Control': 'private, no-store',
                            'X-Content-Type-Options': 'nosniff',
                          },
                        });
                      },
                      catch: () => new PersonLookupUnavailable(),
                    }),
                  );
                  yield* Effect.annotateCurrentSpan(
                    'http.response.status_code',
                    Exit.isSuccess(result) ? result.value.status : 404,
                  );
                  return result;
                });
                let result: Exit.Exit<Response, PersonLookupUnavailable> | undefined;
                yield* operation.pipe(
                  Effect.tap((exit) =>
                    Effect.sync(() => {
                      result = exit;
                    }),
                  ),
                  Effect.asVoid,
                  Effect.withSpan('po_profile.person.read', {}, { captureStackTrace: false }),
                );
                return yield* result!;
              }),
              { signal: AbortSignal.any([request.signal, signal]) },
            );
            return Exit.isSuccess(exit) ? exit.value : notFound();
          }
          if (path !== '/current' && path !== '/profiles' && path !== '/pick')
            return Response.json({ error: 'Not found' }, { status: 404 });
          const allow = path === '/current' ? 'GET, PUT' : path === '/pick' ? 'POST' : 'GET';
          if (!allow.split(', ').includes(request.method))
            return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: allow } });
          if (path === '/current' && request.method === 'GET') {
            const profile = agent.context.selection.profile ?? null;
            const applied = runtime.readSelection();
            const wakePeriodMs = applied?.profileName === profile ? applied?.settings?.wake?.periodMs : undefined;
            return Response.json({ profile, ...(wakePeriodMs === undefined ? {} : { wakePeriodMs }) });
          }
          const input = {
            agent,
            path: filePath,
            fs,
            homeDirectory: host.context.homeDirectory,
            sources: sources(),
            scope: profileScope,
            state,
            invocation,
            signal: AbortSignal.any([request.signal, signal]),
          };
          return path === '/profiles' ? listSessionProfiles(input) : selectSessionProfile(input, request);
        },
        close() {},
      }),
    };
  }),
);
