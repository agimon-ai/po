import { loadProfilesAsync } from '@agimon-ai/po-config/profiles';
import { poApiCallerFrom, type PoApi } from '@agimon-ai/po-core/packageApi';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Path, Effect } from 'effect';
import { Check } from 'typebox/value';

import { PersonProfileConflictError } from '../../../../dataTypes/personProfileErrors';
import { ProfileCreationError } from '../../../../dataTypes/profileCreationErrors';
import { UpdatePersonProfileSchema, UpdatePersonAvatarSchema } from '../../../../schemas/apiContracts';
import { listLaunchProfiles } from '../../../../services/launchProfiles';
import { PERSON_PROFILE_CONTRACT } from '../../../../services/personProfile';
import {
  isProfileAdminPath,
  PROFILE_ADMIN_CONTRACT,
  serveProfileAdminRequest,
} from '../../../../services/profileAdmin';
import { validateProfileAvatar } from '../../../../services/profileCreation';
import { PROFILE_TENANCY_CONTRACT } from '../../../../services/profileTenancy';
import hostRoot from '../../root.server';

const LAUNCH_PROFILES_PATH = '/launch-profiles';

/**
 * Lists Home launch profiles and serves profile management. Host mount only: workspaces and sessions already own
 * `profile`. Every write runs in the host profile admin's one queue, shared with the Help agent and trusted plugins.
 * A hosted service that binds `po/profile-tenancy` gets only the management API, per verified caller: org profiles
 * and the caller's private ones, never this host's own home.
 */
export default defineRoute(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const invocation = yield* PoInvocation;
    const { host, scope, fs, sources, signal } = yield* hostRoot.tag;
    // Person profiles, tenancy and the administration are read per request: each may be rebound while the host runs.
    const api: PoApi = {
      basePath: 'profile',
      start: (api) => {
        return {
          async fetch(request: Request) {
            const pathname = new URL(request.url).pathname;
            const tenancy = scope.resolve(PROFILE_TENANCY_CONTRACT);
            if (tenancy) {
              if (!isProfileAdminPath(pathname)) return Response.json({ error: 'Not found' }, { status: 404 });
              return tenancy.serve(request, pathname);
            }
            if (pathname === '/me' || pathname === '/me/avatar') {
              if (request.method !== 'GET' && request.method !== 'PUT')
                return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET, PUT' } });
              // The host server strips untrusted stamps and stamps admitted local requests itself.
              // Missing or contradictory stamps must never fall back to the owner here.
              const caller = poApiCallerFrom(request.headers);
              if (
                !caller ||
                (caller.locality === 'remote' &&
                  (caller.access === 'member' ? !caller.principal : caller.access !== 'owner'))
              )
                return Response.json({ error: 'Verified caller required' }, { status: 403 });
              const principal = caller.principal;
              const service = scope.resolve(PERSON_PROFILE_CONTRACT);
              if (!service) return Response.json({ error: 'Person profile storage unavailable' }, { status: 503 });
              try {
                if (request.method === 'GET') {
                  const profile = await service.read(principal);
                  return Response.json(
                    pathname === '/me'
                      ? profile
                      : {
                          avatar: profile.avatar ?? null,
                          revision: profile.revision,
                        },
                  );
                }
                const body: unknown = await request.json().catch(() => undefined);
                if (
                  pathname === '/me' ? !Check(UpdatePersonProfileSchema, body) : !Check(UpdatePersonAvatarSchema, body)
                )
                  return Response.json({ error: 'Invalid profile update' }, { status: 400 });
                if (Check(UpdatePersonProfileSchema, body) && pathname === '/me')
                  return Response.json(await service.update(principal, body));
                if (Check(UpdatePersonAvatarSchema, body)) {
                  const avatar = body.avatar === null ? null : validateProfileAvatar(body.avatar).dataUrl;
                  return Response.json(
                    await service.update(principal, {
                      avatar,
                      expectedProfileId: body.expectedProfileId,
                      expectedRevision: body.expectedRevision,
                    }),
                  );
                }
                return Response.json({ error: 'Invalid profile update' }, { status: 400 });
              } catch (error) {
                if (error instanceof PersonProfileConflictError || error instanceof ProfileCreationError)
                  return Response.json({ error: error.message }, { status: error.status });
                return Response.json({ error: 'Person profile storage unavailable' }, { status: 503 });
              }
            }
            if (pathname === LAUNCH_PROFILES_PATH) {
              if (request.method !== 'GET')
                return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'GET' } });
              const homeDirectory = api.homeDirectory ?? host.context.homeDirectory;
              if (!homeDirectory) return Response.json({ error: 'Profile storage unavailable' }, { status: 503 });
              let files;
              try {
                // Read from Po's home as the coordinator check does. `$HOME` would add `$HOME/.po` as a repository
                // layer and list profiles this host refuses whenever PO_HOME points elsewhere.
                const root = poHomeDirectory(homeDirectory, host.context.environment ?? {}, path);
                files = await loadProfilesAsync(
                  fs,
                  root,
                  BACKGROUND_CONTEXT,
                  homeDirectory,
                  host.context.environment,
                  path,
                );
              } catch {
                return Response.json({ error: 'Profile configuration is unavailable' }, { status: 500 });
              }
              return Response.json(
                await listLaunchProfiles({
                  invocation,
                  files,
                  sources,
                  scope: {},
                  signal: AbortSignal.any([request.signal, signal]),
                }),
              );
            }
            if (isProfileAdminPath(pathname)) {
              const service = scope.resolve(PROFILE_ADMIN_CONTRACT);
              if (!service) return Response.json({ error: 'Profile storage unavailable' }, { status: 503 });
              return serveProfileAdminRequest(service, request, pathname, signal);
            }
            return Response.json({ error: 'Not found' }, { status: 404 });
          },
          close() {},
        };
      },
    };
    return api;
  }),
);
