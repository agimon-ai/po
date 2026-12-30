import { loadProfileManagementCatalogAsync, parseProfileObjectives } from '@agimon-ai/po-config/profiles';
import { poApiCallerFrom } from '@agimon-ai/po-core/packageApi';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, createSerialRunner } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Check } from 'typebox/value';

import {
  MANAGEMENT_DEFAULT_PATH,
  MANAGEMENT_MEMORY_PATH,
  MANAGEMENT_NAME_PARAMETER,
  MANAGEMENT_PATH,
  MANAGEMENT_PROFILE_PATH,
  MANAGEMENT_SCRIPTS_PATH,
  MANAGEMENT_STATUS_PATH,
  PERSONA_TEXT_MAX_CHARS,
  PROFILE_ADMIN_SERVICE,
} from '../../constants/profileManagement';
import { ProfileAdminError } from '../../dataTypes/profileAdminErrors';
import { ProfileCreationError } from '../../dataTypes/profileCreationErrors';
import {
  CreateProfileSchema,
  EditDefaultSchema,
  EditProfileBatchSchema,
  EditProfileSchema,
  MemoryWriteSchema,
} from '../../schemas/apiContracts';
import type { ManagementProfileDetail } from '../../types/profileManagement';
import { createPersonaProfile } from '../profileCreation';
import {
  ROUTINE_APPROVAL,
  deleteManagementProfile,
  editManagementBatchResponse,
  editManagementResponse,
  managementCatalogResponse,
  managementMemoryResponse,
  managementProfileResponse,
  managementScriptsResponse,
  managementStatusResponse,
} from '../profileManagement';
import type { ManagementInput } from '../profileManagement/type';
import {
  type ProfileAdmin,
  type ProfileAdminCall,
  type ProfileAdminClient,
  type ProfileAdminDependencies,
  type TenantProfileWrites,
} from './type';

const HOST_SOURCE = 'host';
const PROFILES_PATH = '/profiles';
const MANAGEMENT_PATHS: ReadonlySet<string> = new Set([
  MANAGEMENT_PATH,
  MANAGEMENT_PROFILE_PATH,
  MANAGEMENT_DEFAULT_PATH,
  MANAGEMENT_MEMORY_PATH,
  MANAGEMENT_SCRIPTS_PATH,
  MANAGEMENT_STATUS_PATH,
]);

/** Whether `pathname` is one the management HTTP API answers, `/profiles` creation included. */
export function isProfileAdminPath(pathname: string): boolean {
  return pathname === PROFILES_PATH || MANAGEMENT_PATHS.has(pathname);
}

/** Script source and writes stay with the stamped owner. Step-up is enforced at the remote boundary and here. */
export function refuseScriptRequest(request: Request): Response | undefined {
  const caller = poApiCallerFrom(request.headers);
  // Personal paired devices have no federation access stamp. A named member is never the owner.
  if (!caller || (caller.locality === 'remote' && caller.access !== 'owner' && (caller.access || caller.principal)))
    return Response.json({ error: 'Verified owner required' }, { status: 403 });
  if (caller.locality === 'remote' && request.method !== 'GET' && caller.stepUp !== 'verified')
    return Response.json({ error: 'Fresh step-up required' }, { status: 403 });
  return undefined;
}
/**
 * The management HTTP API over one administration: `/management` and its sections, and `/profiles` creation. Every
 * write runs in that administration's one queue. `hostSignal` is the serving host's lifetime.
 */
export async function serveProfileAdminRequest(
  service: ProfileAdmin,
  request: Request,
  pathname: string,
  hostSignal: AbortSignal,
  tenantWrites?: TenantProfileWrites,
): Promise<Response> {
  const signal = AbortSignal.any([request.signal, hostSignal]);
  const refuseWrite = async () => {
    const refusal = await tenantWrites?.authorize();
    if (!refusal) signal.throwIfAborted();
    return refusal;
  };
  // The caller's revision publisher runs inside the same queue as the file save, before success is returned.
  const saved = async (name: string, response: Response): Promise<Response> => {
    if (!response.ok || !tenantWrites?.publishRevision) return response;
    try {
      await tenantWrites.publishRevision(name);
      return response;
    } catch {
      const error = 'Profile revision could not be saved. Reload before saving again.';
      // These are the saved file revisions, not a published version. A retry must still pass normal edit checks.
      const retry: unknown = pathname === MANAGEMENT_PROFILE_PATH ? await response.json() : undefined;
      return Response.json({ error, retry }, { status: 503 });
    }
  };
  if (pathname === PROFILES_PATH) {
    if (request.method !== 'POST')
      return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: 'POST' } });
    const body: unknown = await request.json().catch(() => undefined);
    if (!Check(CreateProfileSchema, body)) return Response.json({ error: 'Invalid profile' }, { status: 400 });
    return service.write(async () => {
      const refusal = await refuseWrite();
      if (refusal) return refusal;
      const { fs: files, homeDirectory, environment } = service.dependencies;
      try {
        const { name, updated } = await createPersonaProfile(
          { path: service.dependencies.path, fs: files, homeDirectory, context: BACKGROUND_CONTEXT, environment },
          body,
        );
        return saved(name, Response.json({ name }, { status: updated ? 200 : 201 }));
      } catch (error) {
        if (error instanceof ProfileCreationError)
          return Response.json({ error: error.message }, { status: error.status });
        throw error;
      }
    });
  }
  const memory = pathname === MANAGEMENT_MEMORY_PATH;
  const scripts = pathname === MANAGEMENT_SCRIPTS_PATH;
  if (scripts) {
    const refusal = refuseScriptRequest(request);
    if (refusal) return refusal;
  }
  const read = request.method === 'GET' && pathname !== MANAGEMENT_DEFAULT_PATH;
  const write =
    memory || scripts
      ? request.method === 'POST' || request.method === 'DELETE'
      : (request.method === 'PUT' && pathname !== MANAGEMENT_PATH && pathname !== MANAGEMENT_STATUS_PATH) ||
        (request.method === 'DELETE' && pathname === MANAGEMENT_PROFILE_PATH);
  if (!read && !write) {
    const Allow =
      memory || scripts
        ? 'GET, POST, DELETE'
        : pathname === MANAGEMENT_PATH || pathname === MANAGEMENT_STATUS_PATH
          ? 'GET'
          : pathname === MANAGEMENT_DEFAULT_PATH
            ? 'PUT'
            : 'GET, PUT, DELETE';
    return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow } });
  }
  // An incomplete request body must not hold the profile authority's queue.
  const body: unknown = write && request.method !== 'DELETE' ? await request.json().catch(() => undefined) : undefined;
  const { memory: memoryStore, activity, calendar, wake } = service.dependencies;
  const manage = async () => {
    const input = await service.input(signal);
    if (input instanceof Response) return input;
    if (write) {
      const refusal = await refuseWrite();
      if (refusal) return refusal;
    }
    const query = new URL(request.url).searchParams;
    if (memory || scripts) {
      try {
        input.signal.throwIfAborted();
        if (scripts) {
          const store = service.dependencies.scripts?.();
          if (!store) return Response.json({ error: 'Profile scripts unavailable' }, { status: 503 });
          return await managementScriptsResponse(input, store, request.method, body, query);
        }
        const store = memoryStore();
        if (!store) return Response.json({ error: 'Profile memory unavailable' }, { status: 503 });
        return await managementMemoryResponse(input, store, request.method, body, query);
      } catch {
        input.signal.throwIfAborted();
        return Response.json({ error: 'Profile configuration is unavailable' }, { status: 503 });
      }
    }
    if (pathname === MANAGEMENT_STATUS_PATH) {
      try {
        return await managementStatusResponse(input, activity(), calendar(), query, tenantWrites?.readStatus, wake?.());
      } catch {
        input.signal.throwIfAborted();
        return Response.json({ error: 'Profile storage unavailable' }, { status: 503 });
      }
    }
    if (request.method === 'DELETE') {
      try {
        return await deleteManagementProfile(
          input,
          memoryStore(),
          activity(),
          query,
          undefined,
          tenantWrites?.hasPinnedUse,
          tenantWrites?.authorize,
        );
      } catch {
        input.signal.throwIfAborted();
        return Response.json({ error: 'Profile storage unavailable' }, { status: 503 });
      }
    }
    if (write) {
      if (pathname === MANAGEMENT_DEFAULT_PATH && Check(EditDefaultSchema, body)) {
        if (body.profile !== null) {
          const qualified = await tenantWrites?.saveQualifiedDefault?.(body.profile, () =>
            editManagementResponse(input, body, query, true),
          );
          if (qualified) return qualified;
        }
        return editManagementResponse(input, body, query);
      }
      if (pathname === MANAGEMENT_PROFILE_PATH) {
        const name = query.get(MANAGEMENT_NAME_PARAMETER) ?? '';
        if (Check(EditProfileSchema, body)) return saved(name, await editManagementResponse(input, body, query));
        if (Check(EditProfileBatchSchema, body))
          return saved(name, await editManagementBatchResponse(input, body.edits, query));
      }
      return Response.json({ error: 'Invalid profile edit' }, { status: 400 });
    }
    try {
      return await (pathname === MANAGEMENT_PATH
        ? managementCatalogResponse(input)
        : managementProfileResponse(input, query));
    } catch {
      input.signal.throwIfAborted();
      return Response.json({ error: 'Profile configuration is unavailable' }, { status: 503 });
    }
  };
  return write ? service.write(manage) : manage();
}

const named = (name: string, extra: Record<string, string> = {}) =>
  new URLSearchParams({ [MANAGEMENT_NAME_PARAMETER]: name, ...extra });

/** The management helpers answer HTTP responses; a client answers their body or throws their refusal. */
export async function unwrap<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  if (response.ok) return (await response.json()) as T;
  const body: unknown = await response.json().catch(() => undefined);
  const error = (body as { error?: unknown } | undefined)?.error;
  throw new ProfileAdminError({
    status: response.status,
    message: typeof error === 'string' ? error : 'Profile request failed',
  });
}

/**
 * The host's one profile administration: the management HTTP API, the Help `profileAdmin` namespace and trusted
 * plugins all write through its single queue, so none of them can save over another's change.
 */
export function createProfileAdmin(dependencies: ProfileAdminDependencies): ProfileAdmin {
  const queue = createSerialRunner();
  const { fs, homeDirectory, environment, context } = dependencies;

  async function input(signal: AbortSignal): Promise<ManagementInput | Response> {
    let managed;
    try {
      // The same Po home the launch catalog reads, so a listed profile is one this host can start.
      managed = await loadProfileManagementCatalogAsync(
        fs,
        poHomeDirectory(homeDirectory, environment, dependencies.path),
        context,
        homeDirectory,
        environment,
        dependencies.path,
      );
    } catch {
      return Response.json({ error: 'Profile configuration is unavailable' }, { status: 500 });
    }
    return {
      path: dependencies.path,
      fs,
      context,
      managed,
      sources: dependencies.sources(),
      scope: {},
      signal: AbortSignal.any([signal, dependencies.signal]),
      ...(dependencies.invocation ? { invocation: dependencies.invocation } : {}),
      includeDefaultRevision: true,
    };
  }

  /** Builds a fresh input, runs `operation` with it, and answers its body or throws its refusal. */
  async function run<T>(call: ProfileAdminCall, operation: (input: ManagementInput) => Promise<Response>): Promise<T> {
    const loaded = await input(call.signal);
    return unwrap<T>(loaded instanceof Response ? loaded : await operation(loaded));
  }

  function client(source: string): ProfileAdminClient {
    /**
     * A write, logged by operation, source, profile and outcome only. Local writes share the one queue; a write a
     * plugin source saves remotely carries its own conflict check, so it never holds the queue.
     */
    async function write<T>(
      operation: string,
      profile: string | undefined,
      call: ProfileAdminCall,
      task: () => Promise<T>,
      queued = true,
    ): Promise<T> {
      try {
        // A caller that gave up, or a host that stopped, while this waited in the queue writes nothing.
        const guarded = () => {
          AbortSignal.any([call.signal, dependencies.signal]).throwIfAborted();
          return task();
        };
        const result = await (queued ? queue(guarded) : guarded());
        dependencies.log?.({ operation, source, profile, outcome: 'ok' });
        return result;
      } catch (error) {
        dependencies.log?.({
          operation,
          source,
          profile,
          outcome: error instanceof ProfileAdminError ? error.status : 500,
        });
        throw error;
      }
    }

    /** A plugin may not write a contributed profile another source supplies. */
    async function owned(name: string, call: ProfileAdminCall): Promise<void> {
      if (source === HOST_SOURCE) return;
      const detail = await run<ManagementProfileDetail>(call, (loaded) =>
        managementProfileResponse(loaded, named(name)),
      );
      if (detail.origin === 'plugin' && detail.sourceId !== source)
        throw new ProfileAdminError({ status: 403, message: 'Profile belongs to another source' });
    }

    const memory = <T>(call: ProfileAdminCall, name: string, method: string, body: unknown, query = named(name)) =>
      run<T>(call, async (loaded) => {
        const store = dependencies.memory();
        if (!store) return Response.json({ error: 'Profile memory unavailable' }, { status: 503 });
        return managementMemoryResponse(loaded, store, method, body, query);
      });

    async function scripts<T>(
      call: ProfileAdminCall,
      method: string,
      body: unknown,
      query: URLSearchParams,
    ): Promise<T> {
      if (source !== HOST_SOURCE)
        throw new ProfileAdminError({ status: 403, message: 'Only the owner can manage profile scripts' });
      return run<T>(call, async (loaded) => {
        const store = dependencies.scripts?.();
        if (!store) return Response.json({ error: 'Profile scripts unavailable' }, { status: 503 });
        return managementScriptsResponse(loaded, store, method, body, query);
      });
    }

    const scriptQuery = (name: string, script: string, session?: string) => {
      const query = named(name, { script });
      if (session !== undefined) query.set('session', session);
      return query;
    };
    /** The source that supplies the winning profile, when this caller may use it. A shadowing file profile wins. */
    async function playbookSource(name: string, call: ProfileAdminCall) {
      const detail = await run<ManagementProfileDetail>(call, (loaded) =>
        managementProfileResponse(loaded, named(name)),
      );
      if (detail.origin !== 'plugin')
        throw new ProfileAdminError({
          status: 409,
          message: 'Profile is not supplied by a plugin. Edit its playbook section instead.',
        });
      if (source !== HOST_SOURCE && detail.sourceId !== source)
        throw new ProfileAdminError({ status: 403, message: 'Profile belongs to another source' });
      const hooks = dependencies.sources()?.source(detail.sourceId);
      if (!hooks?.readPlaybook || !hooks.writePlaybook)
        throw new ProfileAdminError({ status: 403, message: 'This profile’s playbook is read-only' });
      return { hooks, signal: AbortSignal.any([call.signal, dependencies.signal]) };
    }

    async function read(name: string, call: ProfileAdminCall) {
      const detail = await run<ManagementProfileDetail>(call, (loaded) =>
        managementProfileResponse(loaded, named(name)),
      );
      const sources = dependencies.sources();
      if (detail.origin !== 'plugin' || !dependencies.sourceObjectives || !sources || source !== HOST_SOURCE)
        return detail;
      const { revision } = await dependencies.sourceObjectives.snapshot(sources, detail.sourceId, name);
      return { ...detail, revisions: { ...detail.revisions, settings: revision } };
    }

    return {
      list: (call) => run(call, managementCatalogResponse),
      read,
      status: (name, call) =>
        run(call, (loaded) =>
          managementStatusResponse(
            loaded,
            dependencies.activity(),
            dependencies.calendar(),
            named(name),
            undefined,
            dependencies.wake?.(),
          ),
        ),
      create: (body, call) =>
        write('create', typeof body?.alias === 'string' ? body.alias : undefined, call, async () => {
          if (!Check(CreateProfileSchema, body))
            throw new ProfileAdminError({ status: 400, message: 'Invalid profile' });
          try {
            const { name } = await createPersonaProfile(
              { path: dependencies.path, fs, homeDirectory, context, environment },
              body,
            );
            return { name };
          } catch (error) {
            if (error instanceof ProfileCreationError)
              throw new ProfileAdminError({ status: error.status, message: error.message });
            throw error;
          }
        }),
      edit: (name, edits, call) =>
        write('edit', name, call, async () => {
          if (!Check(EditProfileBatchSchema, { edits }))
            throw new ProfileAdminError({ status: 400, message: 'Invalid profile edit' });
          if (
            source !== HOST_SOURCE &&
            edits.some((edit) => edit.section === 'settings' && edit.values.objectives !== undefined)
          ) {
            throw new ProfileAdminError({ status: 403, message: 'Only the owner can edit profile objectives' });
          }
          const edit = edits[0];
          const sources = dependencies.sources();
          if (
            dependencies.sourceObjectives &&
            sources &&
            edit?.section === 'settings' &&
            edit.values.objectives !== undefined
          ) {
            const detail = await run<ManagementProfileDetail>(call, (loaded) =>
              managementProfileResponse(loaded, named(name)),
            );
            if (detail.origin === 'plugin') {
              if (edits.length !== 1 || Object.keys(edit.values).length !== 1)
                throw new ProfileAdminError({ status: 403, message: 'Only objectives can be changed' });
              const current = await dependencies.sourceObjectives.snapshot(sources, detail.sourceId, name);
              if (current.revision !== edit.revision)
                throw new ProfileAdminError({ status: 409, message: 'Profile objectives changed' });
              const next =
                edit.values.objectives === null ? null : parseProfileObjectives(name, edit.values.objectives);
              const settings = await current.save(next, AbortSignal.any([call.signal, dependencies.signal]));
              return { revisions: { settings } };
            }
          }
          const approval =
            source === HOST_SOURCE && 'routineApproval' in call && call.routineApproval === ROUTINE_APPROVAL
              ? ROUTINE_APPROVAL
              : undefined;
          const snapshot = structuredClone(edits);
          return run(call, (loaded) => editManagementBatchResponse(loaded, snapshot, named(name), approval));
        }),
      delete: (name, call) =>
        write('delete', name, call, () =>
          run(call, (loaded) =>
            deleteManagementProfile(
              loaded,
              dependencies.memory(),
              dependencies.activity(),
              named(name),
              call.expectedRevisions,
            ),
          ),
        ),
      setDefault: (body, call) =>
        write('setDefault', typeof body?.profile === 'string' ? body.profile : undefined, call, async () => {
          if (!Check(EditDefaultSchema, body))
            throw new ProfileAdminError({ status: 400, message: 'Invalid profile edit' });
          return run(call, (loaded) => editManagementResponse(loaded, body, new URLSearchParams()));
        }),
      listMemory: (name, { query, cursor }, call) =>
        memory(
          call,
          name,
          'GET',
          undefined,
          named(name, { ...(query ? { query } : {}), ...(cursor ? { cursor } : {}) }),
        ),
      readMemory: (name, id, call) => memory(call, name, 'GET', undefined, named(name, { id })),
      writeMemory: (name, body, call) =>
        write('writeMemory', name, call, async () => {
          if (!Check(MemoryWriteSchema, body)) throw new ProfileAdminError({ status: 400, message: 'Invalid memory' });
          await owned(name, call);
          return memory(call, name, 'POST', body);
        }),
      forgetMemory: (name, id, revision, call) =>
        write('forgetMemory', name, call, async () => {
          await owned(name, call);
          return memory(call, name, 'DELETE', undefined, named(name, { id, revision: String(revision) }));
        }),
      listScripts: (name, call) => scripts(call, 'GET', undefined, named(name)),
      readScript: (name, script, session, call) => scripts(call, 'GET', undefined, scriptQuery(name, script, session)),
      promoteScript: (name, body, call) =>
        write('promoteScript', name, call, () => scripts(call, 'POST', body, named(name))),
      removeScript: (name, { script, session, revision }, call) =>
        write(session === undefined ? 'removeScript' : 'discardScript', name, call, () => {
          const query = scriptQuery(name, script, session);
          query.set('revision', revision);
          return scripts(call, 'DELETE', undefined, query);
        }),
      readPlaybook: async (name, call) => {
        const { hooks, signal } = await playbookSource(name, call);
        const { text, revision } = await hooks.readPlaybook!(name, undefined, signal);
        return { text, revision };
      },
      writePlaybook: (name, input, call) =>
        write(
          'writePlaybook',
          name,
          call,
          async () => {
            const { text, expectedRevision } = input ?? {};
            if (
              typeof text !== 'string' ||
              text.length > PERSONA_TEXT_MAX_CHARS ||
              typeof expectedRevision !== 'string' ||
              !expectedRevision ||
              expectedRevision.length > 256
            )
              throw new ProfileAdminError({ status: 400, message: 'Invalid playbook edit' });
            const { hooks, signal } = await playbookSource(name, call);
            const saved = await hooks.writePlaybook!(name, { text, expectedRevision }, undefined, signal);
            if (!saved)
              throw new ProfileAdminError({
                status: 409,
                message: 'Playbook changed since it was read. Nothing was saved.',
              });
            return { revision: saved.revision };
          },
          false,
        ),
    };
  }

  const host = client(HOST_SOURCE);
  return {
    host,
    forSource(sourceId) {
      if (!sourceId || sourceId === HOST_SOURCE)
        throw new ProfileAdminError({ status: 400, message: 'Invalid profile source' });
      return client(sourceId);
    },
    wakeDefaults: {
      async read(name, call) {
        const { wake, revisions } = await host.read(name, call);
        const revision = revisions.settings;
        return { ...(wake ? { wake } : {}), ...(revision ? { revision } : {}), readOnly: revision === undefined };
      },
      async write(name, { wake, expectedRevision }, call) {
        // The only key it names is `wake`, so the settings writer leaves preset, domains and timezone as they are.
        const { revisions } = await host.edit(
          name,
          [{ section: 'settings', revision: expectedRevision, values: { wake } }],
          call,
        );
        const revision = revisions.settings;
        if (revision === undefined) throw new ProfileAdminError({ status: 500, message: 'Profile request failed' });
        return { revision };
      },
    },
    write: queue,
    input,
    dependencies,
  };
}

/** One administration per host: every profile write runs in its single queue. */
export const PROFILE_ADMIN_CONTRACT = defineServiceContract<ProfileAdmin>()(PROFILE_ADMIN_SERVICE, {
  scope: 'host',
  description: 'Serializes profile management writes (profiles, defaults, memory, scripts) for this host.',
});
