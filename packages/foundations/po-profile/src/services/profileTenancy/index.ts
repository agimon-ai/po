import { inlineProfile, readPersonaFilesAsync, type AgentProfile } from '@agimon-ai/po-config/profiles';
import { poApiCallerFrom, poSessionStarterFrom, type PoSessionStarter } from '@agimon-ai/po-core/packageApi';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, getOrThrow, readTextIfExists, writeFileAtomic } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Check } from 'typebox/value';

import {
  MANAGEMENT_MEMORY_PATH,
  MANAGEMENT_PATH,
  MANAGEMENT_PROFILE_PATH,
  MANAGEMENT_SCOPE_PARAMETER,
  MANAGEMENT_SCRIPTS_PATH,
  PROFILE_TENANCY_SERVICE,
} from '../../constants/profileManagement';
import { OrgProfileUseSchema } from '../../schemas/apiContracts';
import type {
  ManagementCatalog,
  ManagementDefault,
  ManagementProfileDetail,
  ManagementProfileSummary,
  ProfileTenantScope,
} from '../../types/profileManagement';
import { displayIdentity } from '../launchProfiles';
import { createProfileActivity } from '../profileActivity';
import { createProfileAdmin, serveProfileAdminRequest } from '../profileAdmin';
import type { ProfileAdmin } from '../profileAdmin/type';
import { createDeadline } from '../profileResolution';
import type {
  OrgProfilePin,
  OrgProfileUse,
  ProfileTenancy,
  TenantLaunchProfile,
  TenantProfileRef,
  TenantProfiles,
  TenantProfilesOptions,
} from './type';

/** Bound once by the owner: management and org admission share this instance. */
export const PROFILE_TENANCY_CONTRACT = defineServiceContract<TenantProfiles>()(PROFILE_TENANCY_SERVICE, {
  scope: 'host',
  description: 'Manages tenant profiles and pins verified organization profiles.',
});

/** A hosted level answers within this long, so one slow membership check cannot hold a request open. */
const TENANCY_TIMEOUT_MS = 30_000;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const CALLER_REQUIRED_ERROR = 'Verified caller required';
const AUTHORITY_UNAVAILABLE_ERROR = 'Profile authority unavailable';
const ORG_EDIT_REQUIRED_ERROR = 'Owner or admin role required';
const refusal = (status: number, error: string) => Response.json({ error }, { status });
const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const MEMBERSHIP_REQUIRED = 'Organization membership required.';

/** Marks one scope's answer: its scope, and an org profile a member may only read. */
function label<T extends ManagementProfileSummary | ManagementProfileDetail>(
  entry: T,
  scope: ProfileTenantScope,
  editable: boolean,
): T {
  return editable ? { ...entry, scope } : { ...entry, scope, editableSections: [], readOnlyReason: 'role' };
}

const REVISION_RECORD = /^([1-9][0-9]*) ([a-f0-9]{64})$/u;
const PIN_EXTENSION = '.json';

async function sha256(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function profileHome(admin: ProfileAdmin): string {
  const { homeDirectory, environment } = admin.dependencies;
  return poHomeDirectory(homeDirectory, environment, admin.dependencies.path);
}

function revisionPath(admin: ProfileAdmin, key: string): string {
  return admin.dependencies.path.join(profileHome(admin), 'profile-revisions', `${key}.rev`);
}

function useDirectory(admin: ProfileAdmin, key: string): string {
  return admin.dependencies.path.join(profileHome(admin), 'profile-uses', key);
}

async function readRevision(admin: ProfileAdmin, target: string) {
  const { fs, context } = admin.dependencies;
  const text = await readTextIfExists(fs, target, context);
  if (text === undefined) return undefined;
  const match = REVISION_RECORD.exec(text);
  const version = Number(match?.[1]);
  if (!match?.[2] || match[0] !== text || !Number.isSafeInteger(version)) throw new Error('Invalid profile revision.');
  return { version, digest: match[2] };
}

type Projection = Pick<OrgProfilePin, 'personaPrompt' | 'identity' | 'objectives' | 'routines'>;

function fingerprint({ personaPrompt, identity, objectives, routines }: Projection): Promise<string> {
  // Undefined is omitted, preserving the exact original bytes for legacy pins.
  return sha256(JSON.stringify({ schemaVersion: 1, personaPrompt, identity, objectives, routines }));
}

async function projectPersona(admin: ProfileAdmin, profile: AgentProfile): Promise<Projection> {
  const { fs, context } = admin.dependencies;
  const { name } = profile;
  const files = await readPersonaFilesAsync(
    fs,
    profile.personaRoot,
    profile.persona,
    context,
    admin.dependencies.path,
    profile.instructions,
  );
  const projected = inlineProfile({
    name,
    source: name,
    files: Object.fromEntries(files.map(({ file, raw }) => [file, raw])),
    icon: profile.identity?.icon,
  });
  if (!projected.personaPrompt) throw new Error('Organization profile has no persona.');
  const identity = displayIdentity(projected);
  return {
    personaPrompt: projected.personaPrompt,
    ...(profile.routines === undefined ? {} : { routines: [...profile.routines] }),
    ...(profile.objectives === undefined ? {} : { objectives: [...profile.objectives] }),
    ...(identity === undefined ? {} : { identity }),
  };
}

async function projectOrgProfile(admin: ProfileAdmin, name: string, signal: AbortSignal): Promise<Projection> {
  const managed = (await launchInput(admin, signal)).profiles.find((entry) => entry.profile.name === name);
  if (!managed || managed.origin.layer !== 'personal') throw new Error('Profile missing from its org catalog.');
  return projectPersona(admin, managed.profile);
}

async function launchInput(admin: ProfileAdmin, signal: AbortSignal) {
  const input = await admin.input(signal);
  if (input instanceof Response) throw new Error('Profile catalog unavailable.');
  return input.managed;
}

function profileDefault(name: string, scope: ProfileTenantScope): TenantProfileRef {
  // A qualified org choice can be stored in a member's default slot; existing bare names stay local to their home.
  if (scope === 'member' && name.startsWith('org:')) return { scope: 'org', id: name.slice('org:'.length) };
  return { scope, id: name };
}

/** Runs within the org admin write queue. Keep only the binding, not another copy of deleted persona content. */
async function publishOrgRevision(admin: ProfileAdmin, name: string, signal: AbortSignal): Promise<void> {
  const { fs, context } = admin.dependencies;
  const digest = await fingerprint(await projectOrgProfile(admin, name, signal));
  const target = revisionPath(admin, await sha256(name));
  const version = (await readRevision(admin, target))?.version ?? 0;
  if (!Number.isSafeInteger(version + 1)) throw new Error('Invalid profile revision.');
  await writeFileAtomic(fs, target, `${version + 1} ${digest}`, context, admin.dependencies.path);
}

async function readPinnedUse(text: string, name: string): Promise<OrgProfileUse | undefined> {
  let entry: unknown;
  try {
    entry = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    !Check(OrgProfileUseSchema, entry) ||
    entry.pin.ref.id !== name ||
    (await fingerprint(entry.pin)) !== entry.digest
  )
    return undefined;
  return entry;
}

const useFileName = async (workspaceId: string, sessionId: string) =>
  `${await sha256(JSON.stringify([workspaceId, sessionId]))}${PIN_EXTENSION}`;

async function hasPinnedUse(
  admin: ProfileAdmin,
  name: string,
  org: string | undefined,
  sessionExists: TenantProfilesOptions['orgSessionExists'],
  signal: AbortSignal,
  invocation: TenantProfilesOptions['invocation'],
): Promise<boolean> {
  const { fs, context } = admin.dependencies;
  const directory = useDirectory(admin, await sha256(name));
  const entries = await fs.listDir(directory, context);
  if (!entries.ok && entries.error.code === 'not_found') return false;
  // A half-written atomic temp file is not a registered use. An unverifiable committed record blocks deletion.
  const deadline = createDeadline(signal, TENANCY_TIMEOUT_MS, invocation);
  try {
    const stale = await deadline.within(async (limited) => {
      const paths: string[] = [];
      for (const entry of getOrThrow(entries)) {
        limited.throwIfAborted();
        if (!entry.name.endsWith(PIN_EXTENSION)) continue;
        if (!org || !sessionExists) return undefined;
        const target = admin.dependencies.path.join(directory, entry.name);
        const text = await readTextIfExists(fs, target, context);
        const use = text === undefined ? undefined : await readPinnedUse(text, name);
        if (!use || (await useFileName(use.workspaceId, use.sessionId)) !== entry.name) return undefined;
        limited.throwIfAborted();
        if ((await sessionExists(org, use.workspaceId, use.sessionId)) !== false) return undefined;
        paths.push(target);
      }
      return paths;
    });
    signal.throwIfAborted();
    if (stale.status !== 'done') throw new Error('Profile session directory unavailable.');
    if (!stale.value) return true;
    // Session ids are never reused. Reap on profile deletion, never while a referenced session remains listed.
    // ponytail: no eager cleanup on session delete. Add a durable purge receipt if retention must end then.
    for (const target of stale.value) {
      signal.throwIfAborted();
      getOrThrow(await fs.remove(target, { force: true }, context));
    }
    return false;
  } finally {
    deadline.dispose();
  }
}

/**
 * The management API on a hosted service: `?scope=org` reads and, for owners and admins, writes the org's shared
 * profiles, as does a call naming no scope; `?scope=member` the caller's private ones. `?scope=all` on the catalog
 * lists both, the member's default first.
 * There is no profile memory or script storage here.
 */
export function createTenantProfiles(tenancy: ProfileTenancy, options: TenantProfilesOptions): TenantProfiles {
  const foldersFor = (actor: PoSessionStarter, signal: AbortSignal) => {
    const deadline = createDeadline(signal, TENANCY_TIMEOUT_MS, options.invocation);
    return deadline.within((signal) => tenancy.folders(actor, signal)).finally(() => deadline.dispose());
  };
  const orgHomeFor = async (actor: PoSessionStarter, signal: AbortSignal) => {
    const deadline = createDeadline(signal, TENANCY_TIMEOUT_MS, options.invocation);
    try {
      const result = await deadline.within(async (signal) =>
        tenancy.orgHome ? tenancy.orgHome(actor, signal) : (await tenancy.folders(actor, signal))?.org?.home,
      );
      return result.status === 'done' ? result.value : undefined;
    } finally {
      deadline.dispose();
    }
  };
  // Each folder keeps its own write queue, so a folder seen once stays cached for the host's life.
  // ponytail: unbounded per host life; one org's members are few. Upgrade path: an LRU if one host serves many orgs.
  const admins = new Map<string, ProfileAdmin>();
  const adminFor = (home: string): ProfileAdmin => {
    let admin = admins.get(home);
    if (!admin) {
      // This in-memory activity is not authority for Cloud pins; deletion also checks durable use records.
      const activity = createProfileActivity();
      admin = createProfileAdmin({
        path: options.path,
        fs: options.fs,
        homeDirectory: home,
        environment: {},
        context: BACKGROUND_CONTEXT,
        signal: options.signal,
        ...(options.invocation ? { invocation: options.invocation } : {}),
        sources: () => undefined,
        activity: () => activity,
        calendar: () => undefined,
        memory: () => undefined,
        ...(options.log ? { log: options.log } : {}),
      });
      admins.set(home, admin);
    }
    return admin;
  };
  const catalog = async (home: string, request: Request) => {
    const response = await serveProfileAdminRequest(adminFor(home), request, MANAGEMENT_PATH, options.signal);
    return response.ok ? ((await response.json()) as ManagementCatalog) : response;
  };

  const launchFolders = async (actor: PoSessionStarter) => {
    const result = await foldersFor(actor, options.signal);
    if (result.status !== 'done') throw new Error(AUTHORITY_UNAVAILABLE_ERROR);
    if (!result.value?.org) throw new Error(MEMBERSHIP_REQUIRED);
    return { member: result.value.member, org: result.value.org.home };
  };
  const checkLaunchFolders = async (actor: PoSessionStarter, homes: Awaited<ReturnType<typeof launchFolders>>) => {
    const current = await launchFolders(actor);
    options.signal.throwIfAborted();
    if (homes.member !== current.member || homes.org !== current.org) throw new Error(MEMBERSHIP_REQUIRED);
  };
  const launchItem = async (
    admin: ProfileAdmin,
    scope: ProfileTenantScope,
    { profile, origin }: Awaited<ReturnType<typeof launchInput>>['profiles'][number],
  ): Promise<{ profile: TenantLaunchProfile; version?: number } | undefined> => {
    options.signal.throwIfAborted();
    const id = profile.name;
    if (origin.layer !== 'personal' || !PROFILE_ID.test(id)) return undefined;
    let identity;
    let version;
    if (scope === 'member') {
      identity = displayIdentity(profile);
    } else {
      try {
        const revision = await readRevision(admin, revisionPath(admin, await sha256(id)));
        if (!revision) return undefined;
        const projection = await projectPersona(admin, profile);
        if (revision.digest !== (await fingerprint(projection))) return undefined;
        version = revision.version;
        identity = projection.identity;
      } catch {
        // An unreadable or invalid publication cannot be offered or selected.
        return undefined;
      }
    }
    return { profile: { ref: { scope, id }, ...(identity === undefined ? {} : { identity }) }, version };
  };
  const previewLaunch: TenantProfiles['previewLaunch'] = async (actor, explicit) => {
    const homes = await launchFolders(actor);
    const { signal } = options;
    signal.throwIfAborted();
    if (explicit === null) return { profile: null };
    let member;
    let org;
    let choice = explicit;
    if (choice === undefined) {
      member = await launchInput(adminFor(homes.member), signal);
      if (member.defaultProfile !== undefined) choice = profileDefault(member.defaultProfile, 'member');
      if (choice === undefined) {
        org = await launchInput(adminFor(homes.org), signal);
        if (org.defaultProfile !== undefined) choice = profileDefault(org.defaultProfile, 'org');
      }
    }
    let item;
    if (choice) {
      const { scope, id } = choice;
      if (scope !== 'org' && scope !== 'member') throw new Error('Invalid session profile choice.');
      const admin = adminFor(homes[scope]);
      const catalog = (scope === 'org' ? org : member) ?? (await launchInput(admin, signal));
      const entry = catalog.profiles.find(({ profile }) => profile.name === id);
      if (entry) item = await launchItem(admin, scope, entry);
    }
    await checkLaunchFolders(actor, homes);
    if (choice && !item) throw new Error(`Profile '${choice.id}' is not available for this session.`);
    return { profile: item?.profile.ref ?? null, version: item?.version };
  };
  return {
    async launchCatalog(actor) {
      const homes = await launchFolders(actor);
      const profiles: TenantLaunchProfile[] = [];
      for (const scope of ['org', 'member'] as const) {
        const admin = adminFor(homes[scope]);
        for (const entry of (await launchInput(admin, options.signal)).profiles) {
          const item = await launchItem(admin, scope, entry);
          if (item) profiles.push(item.profile);
        }
      }
      await checkLaunchFolders(actor, homes);
      return profiles;
    },
    previewLaunch,
    async resolveLaunch(actor, explicit) {
      return (await previewLaunch(actor, explicit)).profile;
    },
    async pinOrg(actor, workspaceId, sessionId, name, action) {
      const unavailable = `Organization profile '${name}' is not available for this session.`;
      const { signal } = options;
      try {
        const home = await orgHomeFor(actor, signal);
        if (!home) throw new Error(MEMBERSHIP_REQUIRED);
        const admin = adminFor(home);
        return await admin.write(async () => {
          const { fs, context } = admin.dependencies;
          const key = await sha256(name);
          const usePath = async (workspace: string, session: string) =>
            admin.dependencies.path.join(useDirectory(admin, key), await useFileName(workspace, session));
          const readUse = async (file: string, workspace: string, session: string) => {
            const saved = await readTextIfExists(fs, file, context);
            if (saved === undefined) return undefined;
            const use = await readPinnedUse(saved, name);
            if (!use || use.workspaceId !== workspace || use.sessionId !== session)
              throw new Error('Invalid pinned profile.');
            return use;
          };
          const target = await usePath(workspaceId, sessionId);
          const existing = await readUse(target, workspaceId, sessionId);
          const inherit = typeof action === 'object' && 'inheritFrom' in action ? action.inheritFrom : undefined;
          const refresh = typeof action === 'object' && 'refreshFrom' in action;
          if ((action === 'read' || refresh) && !existing) throw new Error('Pinned profile missing.');
          if (refresh && action.refreshFrom !== existing?.pin.version)
            throw new Error('Pinned profile version changed.');
          let use = existing;
          if (inherit) {
            if (
              !options.orgProfileForSession ||
              (inherit.workspaceId === workspaceId && inherit.sessionId === sessionId)
            )
              throw new Error('Invalid profile inheritance source.');
            const source = await readUse(
              await usePath(inherit.workspaceId, inherit.sessionId),
              inherit.workspaceId,
              inherit.sessionId,
            );
            if (!source || source.pin.version !== inherit.version)
              throw new Error('Expected source profile pin is unavailable.');
            if (existing && (existing.pin.version !== source.pin.version || existing.digest !== source.digest))
              throw new Error('Pinned profile already differs from the source.');
            use = { ...source, workspaceId, sessionId };
          } else if (!use || refresh) {
            const revision = await readRevision(admin, revisionPath(admin, key));
            if (!revision) throw new Error('Profile revision missing.');
            if (existing && revision.version < existing.pin.version)
              throw new Error('Profile revision moved backwards.');
            const projection = await projectOrgProfile(admin, name, signal);
            if ((await fingerprint(projection)) !== revision.digest) throw new Error('Profile fingerprint mismatch.');
            use = {
              workspaceId,
              sessionId,
              digest: revision.digest,
              pin: { ref: { scope: 'org', id: name }, version: revision.version, ...projection },
            };
          }
          // Recheck membership after the reads. A queued or restarted caller carries no cached grant.
          if ((await orgHomeFor(actor, signal)) !== home) throw new Error(MEMBERSHIP_REQUIRED);
          // The owner already admitted the directory row; check it again after the membership lookup.
          const { orgProfileForSession } = options;
          if (orgProfileForSession) {
            const { org } = actor;
            if (!org) throw new Error(MEMBERSHIP_REQUIRED);
            const deadline = createDeadline(signal, TENANCY_TIMEOUT_MS, options.invocation);
            try {
              const admitted = async (workspace: string, session: string) => {
                const current = await deadline.within(() => orgProfileForSession(org, workspace, session));
                if (current.status !== 'done' || current.value !== name)
                  throw new Error('Session profile no longer admitted.');
              };
              if (inherit) await admitted(inherit.workspaceId, inherit.sessionId);
              await admitted(workspaceId, sessionId);
            } finally {
              deadline.dispose();
            }
          }
          signal.throwIfAborted();
          if (!existing || use.pin.version !== existing.pin.version) {
            await writeFileAtomic(fs, target, JSON.stringify(use), context, admin.dependencies.path);
          } else if (use.digest !== existing.digest) {
            throw new Error('Profile revision fingerprint changed.');
          }
          return use.pin;
        });
      } catch (cause) {
        throw new Error(unavailable, { cause });
      }
    },
    async readMember(actor, id) {
      try {
        if (!PROFILE_ID.test(id)) throw new Error('Invalid profile id.');
        // The actor's own member folder only, named from their verified identity, while they belong to the org.
        const homes = await launchFolders(actor);
        const admin = adminFor(homes.member);
        const entry = (await launchInput(admin, options.signal)).profiles.find(
          ({ profile, origin }) => profile.name === id && origin.layer === 'personal',
        );
        if (!entry) throw new Error('Profile missing from the member catalog.');
        const projection = await projectPersona(admin, entry.profile);
        await checkLaunchFolders(actor, homes);
        return { ref: { scope: 'member', id }, ...projection };
      } catch (cause) {
        throw new Error(`Profile '${id}' is not available for this session.`, { cause });
      }
    },
    async serve(request, pathname) {
      // Only the verified caller the host stamped, never anything the request says.
      const person = poSessionStarterFrom(poApiCallerFrom(request.headers));
      if (!person) return refusal(FORBIDDEN, CALLER_REQUIRED_ERROR);
      const signal = AbortSignal.any([request.signal, options.signal]);
      const resolution = await foldersFor(person, signal);
      if (resolution.status !== 'done') return refusal(503, AUTHORITY_UNAVAILABLE_ERROR);
      const folders = resolution.value;
      if (!folders) return refusal(FORBIDDEN, CALLER_REQUIRED_ERROR);
      if (pathname === MANAGEMENT_MEMORY_PATH) return refusal(NOT_FOUND, 'Profile memory is not kept on this host');
      if (pathname === MANAGEMENT_SCRIPTS_PATH) return refusal(NOT_FOUND, 'Profile scripts are not kept on this host');
      const url = new URL(request.url);
      // A client that names no scope predates private profiles: it sees the org's, so private ones stay off for it.
      const scope = url.searchParams.get(MANAGEMENT_SCOPE_PARAMETER) ?? 'org';
      url.searchParams.delete(MANAGEMENT_SCOPE_PARAMETER);
      const qualifiedAvailable = async (id: string): Promise<boolean | Response> => {
        if (!folders.org || !PROFILE_ID.test(id)) return false;
        const admin = adminFor(folders.org.home);
        const input = await admin.input(signal);
        if (input instanceof Response) return input;
        const entry = input.managed.profiles.find(({ profile }) => profile.name === id);
        const available = entry !== undefined && (await launchItem(admin, 'org', entry)) !== undefined;
        const current = await foldersFor(person, signal);
        if (current.status !== 'done') return refusal(503, AUTHORITY_UNAVAILABLE_ERROR);
        if (current.value?.member !== folders.member || current.value.org?.home !== folders.org.home)
          return refusal(FORBIDDEN, MEMBERSHIP_REQUIRED);
        signal.throwIfAborted();
        return available;
      };
      const memberDefault = async (value: ManagementDefault | null): Promise<ManagementDefault | null | Response> => {
        if (!value) return null;
        const ref = profileDefault(value.name, 'member');
        if (ref.scope === 'member') return { ...value, scope: 'member' };
        const available = await qualifiedAvailable(ref.id);
        if (available instanceof Response) return available;
        return { ...value, name: ref.id, scope: 'org', available };
      };
      if (scope === 'all' && pathname === MANAGEMENT_PATH && request.method === 'GET') {
        const member = await catalog(folders.member, request);
        if (member instanceof Response) return member;
        const org = folders.org ? await catalog(folders.org.home, request) : undefined;
        if (org instanceof Response) return org;
        const personal = await memberDefault(member.default);
        if (personal instanceof Response) return personal;
        const chosen = personal ?? (org?.default ? { ...org.default, scope: 'org' as const } : null);
        const capabilities = { memory: false, scripts: false, orgEditable: folders.org?.editable ?? false } as const;
        const merged: ManagementCatalog = {
          capabilities,
          profiles: [
            ...(org?.profiles ?? []).map((entry) => label(entry, 'org', folders.org!.editable)),
            ...member.profiles.map((entry) => label(entry, 'member', true)),
          ].map((entry) => ({
            ...entry,
            isDefault: chosen?.available === true && entry.scope === chosen.scope && entry.name === chosen.name,
          })),
          default: chosen,
          readiness: member.readiness === 'ready' && (org?.readiness ?? 'ready') === 'ready' ? 'ready' : 'unavailable',
        };
        return Response.json(merged);
      }
      if (scope !== 'org' && scope !== 'member') return refusal(400, 'Name a scope: org or member');
      const org = scope === 'org' ? folders.org : undefined;
      if (scope === 'org' && !org) return refusal(FORBIDDEN, 'Organization membership required');
      const editable = org?.editable ?? true;
      if (request.method !== 'GET' && !editable) return refusal(FORBIDDEN, ORG_EDIT_REQUIRED_ERROR);
      const home = org?.home ?? folders.member;
      const admin = adminFor(home);
      const readSessions = options.sessions;
      const response = await serveProfileAdminRequest(admin, new Request(url, request), pathname, options.signal, {
        ...(readSessions && {
          async readStatus(name: string) {
            const deadline = createDeadline(signal, TENANCY_TIMEOUT_MS, options.invocation);
            try {
              const result = await deadline.within((limited) => readSessions(person, { scope, id: name }, limited));
              if (result.status !== 'done') throw new Error(AUTHORITY_UNAVAILABLE_ERROR);
              const current = await foldersFor(person, signal);
              if (
                current.status !== 'done' ||
                current.value?.member !== folders.member ||
                current.value.org?.home !== folders.org?.home
              )
                throw new Error(MEMBERSHIP_REQUIRED);
              signal.throwIfAborted();
              return result.value;
            } finally {
              deadline.dispose();
            }
          },
        }),
        async authorize() {
          const current = await foldersFor(person, signal);
          if (current.status !== 'done') return refusal(503, AUTHORITY_UNAVAILABLE_ERROR);
          if (org) {
            if (current.value?.org?.home !== home || !current.value.org.editable)
              return refusal(FORBIDDEN, ORG_EDIT_REQUIRED_ERROR);
          } else if (current.value?.member !== home) {
            return refusal(FORBIDDEN, CALLER_REQUIRED_ERROR);
          }
          return undefined;
        },
        async saveQualifiedDefault(name, save) {
          const ref = profileDefault(name, 'member');
          if (ref.scope !== 'org') return undefined;
          if (scope !== 'member' || !PROFILE_ID.test(ref.id)) return refusal(400, 'Invalid profile edit');
          if (!folders.org) return refusal(FORBIDDEN, MEMBERSHIP_REQUIRED);
          const orgAdmin = adminFor(folders.org.home);
          if (orgAdmin === admin) return refusal(503, AUTHORITY_UNAVAILABLE_ERROR);
          // Only member-to-org takes both queues. Keep the publication stable until the default is saved.
          return orgAdmin.write(async () => {
            const available = await qualifiedAvailable(ref.id);
            if (available instanceof Response) return available;
            return available ? save() : refusal(NOT_FOUND, 'Unknown profile');
          });
        },
        ...(org && {
          publishRevision: (name: string) => publishOrgRevision(admin, name, options.signal),
          hasPinnedUse: (name: string) =>
            hasPinnedUse(admin, name, person.org, options.orgSessionExists, signal, options.invocation),
        }),
      });
      if (
        !response.ok ||
        request.method !== 'GET' ||
        (pathname !== MANAGEMENT_PATH && pathname !== MANAGEMENT_PROFILE_PATH)
      )
        return response;
      if (pathname === MANAGEMENT_PROFILE_PATH)
        return Response.json(label((await response.json()) as ManagementProfileDetail, scope, editable));
      const answer = (await response.json()) as ManagementCatalog;
      const chosen: ManagementDefault | null | Response =
        scope === 'member' ? await memberDefault(answer.default) : answer.default && { ...answer.default, scope };
      if (chosen instanceof Response) return chosen;
      return Response.json({
        ...answer,
        capabilities: { memory: false, scripts: false, orgEditable: folders.org?.editable ?? false },
        profiles: answer.profiles.map((entry) => label(entry, scope, editable)),
        default: chosen,
      } satisfies ManagementCatalog);
    },
  };
}
