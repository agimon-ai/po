import { loadProfileManagementCatalogAsync, loadProfilesAsync } from '@agimon-ai/po-config/profiles';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Path, Effect } from 'effect';

import hostRoot from '../../../../(backend)/root.server';
import {
  MANAGEMENT_MEMORY_PATH,
  MANAGEMENT_PATH,
  MANAGEMENT_PLAYBOOK_PATH,
  MANAGEMENT_PROFILE_PATH,
  MANAGEMENT_SCRIPTS_PATH,
  MANAGEMENT_STATUS_PATH,
} from '../../../../../constants/profileManagement';
import { PROFILE_CALENDAR_ROOT_CONTRACT, PROFILE_WAKE_ROOT_CONTRACT } from '../../../../../services/externalContracts';
import { listLaunchProfiles } from '../../../../../services/launchProfiles';
import { PROFILE_ACTIVITY_CONTRACT } from '../../../../../services/profileActivity';
import { PROFILE_ADMIN_CONTRACT, refuseScriptRequest } from '../../../../../services/profileAdmin';
import {
  managementCatalogResponse,
  managementMemoryResponse,
  managementPlaybookResponse,
  managementProfileResponse,
  managementScriptsResponse,
  managementStatusResponse,
} from '../../../../../services/profileManagement';
import { PROFILE_MEMORY_STORE_CONTRACT } from '../../../../../services/profileMemoryStore';
import { PROFILE_SCRIPT_STORE_CONTRACT } from '../../../../../services/profileScriptStore';
import { readProfileSources, sessionProfileScope } from '../../../../../services/profileSources';

const LAUNCH_PROFILES_PATH = '/launch-profiles';

/**
 * What a launcher may offer before any session exists, and what an owner may manage: names and display data for the
 * first, and a bounded read model with origins for the second. Neither carries an environment value, binding or secret.
 * Memory, scripts and status answer for this workspace's catalog, so a repository profile has them too. Profile
 * files stay host-only writes; the shared playbooks they name live in this workspace, so the owner edits those here.
 */
export default defineRoute(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    // The host root's file system and lifetime; this level's own scope reads the host's services per request.
    const { fs, signal } = yield* hostRoot.tag;
    const invocation = yield* PoInvocation;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const context = yield* PO_SERVER_SCOPE_CONTRACT;
    return {
      basePath: 'profile',
      start: (api) => ({
        async fetch(request: Request) {
          const pathname = new URL(request.url).pathname;
          const memory = pathname === MANAGEMENT_MEMORY_PATH;
          const scripts = pathname === MANAGEMENT_SCRIPTS_PATH;
          const playbook = pathname === MANAGEMENT_PLAYBOOK_PATH;
          if (scripts || playbook) {
            const refusal = refuseScriptRequest(request);
            if (refusal) return refusal;
          }
          const managing =
            memory ||
            scripts ||
            playbook ||
            pathname === MANAGEMENT_PATH ||
            pathname === MANAGEMENT_PROFILE_PATH ||
            pathname === MANAGEMENT_STATUS_PATH;
          if (pathname !== LAUNCH_PROFILES_PATH && !managing)
            return Response.json({ error: 'Not found' }, { status: 404 });
          const allowed = memory || scripts ? ['GET', 'POST', 'DELETE'] : playbook ? ['GET', 'PUT'] : ['GET'];
          if (!allowed.includes(request.method))
            return Response.json(
              { error: 'Method not allowed' },
              { status: 405, headers: { Allow: allowed.join(', ') } },
            );
          const { workspaceId, workspaceRoot } = api;
          if (workspaceId === undefined || workspaceRoot === undefined)
            return Response.json({ error: 'Workspace unavailable' }, { status: 404 });
          const scope = sessionProfileScope(api);
          const homeDirectory = api.homeDirectory ?? api.environment?.HOME;
          if (!homeDirectory) return Response.json({ error: 'Profile storage unavailable' }, { status: 503 });
          const environment = api.environment ?? host.context.environment ?? {};
          // An incomplete request body must not hold the host's write queue.
          const edit = playbook && request.method === 'PUT' ? await request.json().catch(() => undefined) : undefined;
          // Borrow this request's source registry before catalog I/O or the admin write queue.
          const sources = readProfileSources(context, scope);
          const manage = async (files: FileSystem) => {
            let managed;
            try {
              managed = await loadProfileManagementCatalogAsync(
                files,
                workspaceRoot,
                BACKGROUND_CONTEXT,
                homeDirectory,
                environment,
                path,
              );
            } catch {
              return Response.json({ error: 'Profile configuration is unavailable' }, { status: 500 });
            }
            const input = {
              path,
              fs: files,
              context: BACKGROUND_CONTEXT,
              managed,
              sources,
              scope,
              workspaceId,
              invocation,
              signal: AbortSignal.any([request.signal, signal]),
            };
            const query = new URL(request.url).searchParams;
            if (playbook) return managementPlaybookResponse(input, workspaceRoot, request.method, edit, query);
            if (scripts) {
              const store = context.resolve(PROFILE_SCRIPT_STORE_CONTRACT);
              if (!store) return Response.json({ error: 'Profile scripts unavailable' }, { status: 503 });
              const body = request.method === 'POST' ? await request.json().catch(() => undefined) : undefined;
              try {
                return await managementScriptsResponse(input, store, request.method, body, query);
              } catch {
                input.signal.throwIfAborted();
                return Response.json({ error: 'Profile scripts unavailable' }, { status: 503 });
              }
            }
            if (memory) {
              const store = context.resolve(PROFILE_MEMORY_STORE_CONTRACT);
              if (!store) return Response.json({ error: 'Profile memory unavailable' }, { status: 503 });
              try {
                const body = request.method === 'POST' ? await request.json().catch(() => undefined) : undefined;
                return await managementMemoryResponse(input, store, request.method, body, query);
              } catch {
                input.signal.throwIfAborted();
                return Response.json({ error: 'Profile configuration is unavailable' }, { status: 503 });
              }
            }
            if (pathname === MANAGEMENT_STATUS_PATH) {
              // Calendar and Wake depend on this package, so their host roots are read by key, never imported.
              const calendar = context.resolve(PROFILE_CALENDAR_ROOT_CONTRACT);
              const wake = context.resolve(PROFILE_WAKE_ROOT_CONTRACT);
              try {
                return await managementStatusResponse(
                  input,
                  context.resolve(PROFILE_ACTIVITY_CONTRACT),
                  calendar,
                  query,
                  undefined,
                  wake,
                );
              } catch {
                input.signal.throwIfAborted();
                return Response.json({ error: 'Profile storage unavailable' }, { status: 503 });
              }
            }
            return pathname === MANAGEMENT_PATH
              ? managementCatalogResponse(input)
              : managementProfileResponse(input, query);
          };
          if (managing) {
            if ((scripts || playbook) && request.method !== 'GET') {
              const admin = context.resolve(PROFILE_ADMIN_CONTRACT);
              if (!admin) return Response.json({ error: 'Profile storage unavailable' }, { status: 503 });
              const files = fs;
              return admin.write(() => manage(files));
            }
            return manage(fs);
          }
          let files;
          try {
            files = await loadProfilesAsync(fs, workspaceRoot, BACKGROUND_CONTEXT, homeDirectory, environment, path);
          } catch {
            // The configuration error stays in the host log; a response may not carry file contents.
            return Response.json({ error: 'Profile configuration is unavailable' }, { status: 500 });
          }
          const catalog = await listLaunchProfiles({
            files,
            sources,
            scope,
            invocation,
            signal: AbortSignal.any([request.signal, signal]),
          });
          return Response.json(catalog);
        },
        close() {},
      }),
    };
  }),
);
