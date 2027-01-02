import {
  type AgentProfile,
  commitGlobalProfileRootAsync,
  editDefaultProfileText,
  editPersonaFrontMatter,
  editProfileEntryText,
  editProfileSidecarText,
  type ManagedProfile,
  type PersonaFileRead,
  parsePersonaFrontMatter,
  parseProfileSidecar,
  personaPromptHeader,
  ProfileCatalogChangedError,
  readPersonaFilesAsync,
} from '@agimon-ai/po-config/profiles';
import { getOrThrow, removePath, writeFileAtomic } from '@agimon-ai/po-core/platform';
import type { Static } from 'typebox';
import { Check } from 'typebox/value';

import {
  ABSENT_REVISION,
  ENV_KEY_MAX_CHARS,
  ENV_KEYS_MAX,
  MANAGEMENT_NAME_PARAMETER,
  PERSONA_TEXT_LABELS,
  PERSONA_TEXT_MAX_CHARS,
  PLAYBOOK_REFERENCE_MAX_CHARS,
  PLAYBOOK_REFERENCE_PATTERN,
  PLUGIN_PERSONA_LABEL,
  PROFILE_NAME_QUERY_MAX_CHARS,
  PROFILE_SIDECAR_FILE_NAME,
  WAKE_PERIOD_UNITS,
} from '../../constants/profileManagement';
import { MEMORY_LIMIT_MAX } from '../../constants/profileMemory';
import { EditRefused } from '../../dataTypes/profileManagementErrors';
import { ProfileScriptRefusal } from '../../dataTypes/profileScriptStoreErrors';
import {
  type EditDefaultSchema,
  type EditProfileSchema,
  MemoryWriteSchema,
  PlaybookWriteSchema,
  ScriptPromoteSchema,
  ScriptRevisionSchema,
} from '../../schemas/apiContracts';
import type {
  ManagementCatalog,
  ManagementDefault,
  ManagementPersonaText,
  ManagementProfileDetail,
  ManagementProfileSession,
  ManagementProfileSummary,
  ManagementRevisions,
  ManagementWake,
  PersonaTextLabel,
  ProfileOriginLabel,
  ProfileReadOnlyReason,
  ProfileSection,
} from '../../types/profileManagement';
import { displayIdentity } from '../launchProfiles';
import { FILE_PROFILE_SOURCE_ID } from '../launchProfiles/type';
import { profileSessionStatus } from '../profileActivity';
import type { CalendarRootReader, ProfileActivity, WakeRootReader } from '../profileActivity/type';
import { validateProfileAvatar } from '../profileCreation';
import type { ProfileMemoryStore } from '../profileMemoryStore/type';
import { createDeadline, PROFILE_RESOLUTION_TIMEOUT_MS, resolveInitialProfile } from '../profileResolution';
import type { ProfileScriptStore } from '../profileScriptStore/type';
import type { ContributedProfile } from '../profileSources/type';
import type { ManagementInput } from './type';

type Entry =
  | { readonly kind: 'file'; readonly managed: ManagedProfile }
  | { readonly kind: 'source'; readonly sourceId: string; readonly profile: ContributedProfile };

interface Collected {
  readonly entries: readonly Entry[];
  readonly readiness: ManagementCatalog['readiness'];
  readonly choice: Pick<ManagementDefault, 'name' | 'from'> | undefined;
}

/** What the server found when it looked at a profile's files. Paths stay here. */
interface Inspection {
  /** Undefined when the persona files were not read. */
  readonly files: readonly PersonaFileRead[] | undefined;
  readonly editable: readonly ProfileSection[];
  readonly readOnlyReason?: ProfileReadOnlyReason;
  readonly revisions: ManagementRevisions;
}

const entryName = (entry: Entry): string => (entry.kind === 'file' ? entry.managed.profile.name : entry.profile.name);

/** A hex SHA-256 of the text, or the absent sentinel. Opaque to clients: they send it back, never read it. */
async function revisionOf(text: string | undefined): Promise<string> {
  if (text === undefined) return ABSENT_REVISION;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function isInside(input: ManagementInput, directory: string, candidate: string): boolean {
  const relative = input.path.relative(directory, candidate);
  return (
    relative === '' ||
    (!input.path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${input.path.sep}`))
  );
}

/** Inspect the exact write target, not what a file symlink points to. */
async function targetText(input: ManagementInput, filePath: string): Promise<string | undefined> {
  const { fs, context } = input;
  const info = await fs.fileInfo(filePath, context);
  if (!info.ok && info.error.code === 'not_found') return undefined;
  if (getOrThrow(info).kind !== 'file') throw new EditRefused({ status: 403 });
  return getOrThrow(await fs.readTextFile(filePath, context));
}

async function catalogTarget(input: ManagementInput): Promise<string> {
  const { context, fs, managed } = input;
  const location = input.path.dirname(managed.personalFile);
  const info = await fs.fileInfo(location, context);
  // The personal directory can be absent on a fresh host. Do not follow a dangling link.
  const directory =
    !info.ok && info.error.code === 'not_found'
      ? input.path.join(
          getOrThrow(await fs.canonicalPath(input.path.dirname(location), context)),
          input.path.basename(location),
        )
      : getOrThrow(await fs.canonicalPath(location, context));
  return input.path.join(directory, input.path.basename(managed.personalFile));
}

async function personaTarget(input: ManagementInput, managed: ManagedProfile, filename: string): Promise<string> {
  const { fs, context } = input;
  const { profile } = managed;
  const root = profile.personaRoot;
  const relative = input.path.relative(root, input.path.join(profile.personaRoot, profile.persona));
  const canonicalRoot = getOrThrow(await fs.canonicalPath(root, context));
  const directory = input.path.resolve(canonicalRoot, relative);
  if (
    !isInside(input, canonicalRoot, directory) ||
    directory !== getOrThrow(await fs.canonicalPath(directory, context))
  ) {
    throw new EditRefused({ status: 403 });
  }
  const target = input.path.join(directory, ...filename.split('/'));
  // A nested instructions file must not be reached through a linked folder.
  const parent = input.path.dirname(target);
  if (parent !== directory && parent !== getOrThrow(await fs.canonicalPath(parent, context)))
    throw new EditRefused({ status: 403 });
  return target;
}

async function sectionTarget(
  input: ManagementInput,
  managed: ManagedProfile,
  section: ProfileSection,
): Promise<string> {
  if (managed.origin.layer === 'repository') {
    const root = input.repositoryRoutineRoot;
    if (!root || managed.origin.kind !== 'discovered' || section !== 'settings' || managed.profile.personaRoot !== root)
      throw new EditRefused({ status: 403 });
    const target = await personaTarget(input, managed, PROFILE_SIDECAR_FILE_NAME);
    const directory = getOrThrow(await input.fs.canonicalPath(root, input.context));
    if (target !== input.path.join(directory, '.po', 'agents', managed.profile.name, PROFILE_SIDECAR_FILE_NAME))
      throw new EditRefused({ status: 403 });
    return target;
  }
  if (section === 'settings' && managed.origin.kind === 'explicit') {
    if (managed.origin.declaringFile !== input.managed.personalFile) throw new EditRefused({ status: 403 });
    return catalogTarget(input);
  }
  return personaTarget(
    input,
    managed,
    {
      identity: 'profile.md',
      persona: 'SOUL.md',
      playbook: managed.profile.instructions ?? 'AGENTS.md',
      settings: PROFILE_SIDECAR_FILE_NAME,
    }[section],
  );
}

// A reviewed repository edit cannot follow the same alias to a different file, even with identical bytes.
function repositoryRevision(filePath: string, text: string): Promise<string> {
  return revisionOf(JSON.stringify(['repository-routines', filePath, text]));
}

/** Repository settings are offered only for existing, confined sidecars in the session review path. */
async function inspectFileProfile(managed: ManagedProfile, input: ManagementInput): Promise<Inspection> {
  const { profile, origin } = managed;
  if (origin.layer !== 'personal') {
    if (input.repositoryRoutineRoot && origin.kind === 'discovered') {
      try {
        const filePath = await sectionTarget(input, managed, 'settings');
        const text = await targetText(input, filePath);
        if (text !== undefined) {
          const { routines } = parseProfileSidecar(profile.name, text);
          if (JSON.stringify(routines) === JSON.stringify(profile.routines)) {
            const settings = await repositoryRevision(filePath, text);
            return { files: undefined, editable: ['settings'], revisions: { settings } };
          }
        }
      } catch {
        // A missing, moved, linked or malformed sidecar is never an edit target.
      }
    }
    return { files: undefined, editable: [], readOnlyReason: 'repository', revisions: {} };
  }
  let files: PersonaFileRead[];
  try {
    files = await readPersonaFilesAsync(
      input.fs,
      profile.personaRoot,
      profile.persona,
      input.context,
      input.path,
      profile.instructions,
    );
  } catch {
    return { files: undefined, editable: [], readOnlyReason: 'unsupported', revisions: {} };
  }
  const revisions: ManagementRevisions = {};
  const editable: ProfileSection[] = [];
  for (const section of ['identity', 'persona', 'playbook', 'settings'] as const) {
    try {
      const text = await targetText(input, await sectionTarget(input, managed, section));
      if (section === 'persona' && (text === undefined || text.length > PERSONA_TEXT_MAX_CHARS)) continue;
      if (section === 'playbook' && text !== undefined && text.length > PERSONA_TEXT_MAX_CHARS) continue;
      revisions[section] = await revisionOf(text);
      editable.push(section);
    } catch {
      // An unsafe or unavailable target is not editable, without hiding the other sections.
    }
  }
  if (editable.length === 0) return { files, editable, revisions, readOnlyReason: 'unsupported' };
  return { files, editable, revisions };
}

function inspectEntry(entry: Entry, input: ManagementInput): Promise<Inspection> {
  if (entry.kind === 'file') return inspectFileProfile(entry.managed, input);
  return Promise.resolve({ files: undefined, editable: [], readOnlyReason: 'plugin', revisions: {} });
}

function originOf(entry: Entry): ProfileOriginLabel {
  return entry.kind === 'source' ? 'plugin' : entry.managed.origin.layer;
}

/** Waits for the sources once, then lists files and contributed profiles, a file keeping a name a source also holds. */
async function collect(input: ManagementInput): Promise<Collected> {
  input.signal.throwIfAborted();
  const { managed, sources, scope } = input;
  let readiness: ManagementCatalog['readiness'] = 'ready';
  const deadline = createDeadline(input.signal, input.timeoutMs ?? PROFILE_RESOLUTION_TIMEOUT_MS, input.invocation);
  const declared = managed.defaultProfile;
  let choice: Collected['choice'];
  try {
    // Resolution may wait for the chosen profile. Share that wait with the rest of the catalog.
    let ready: Promise<void> | undefined;
    const observedSources = sources && {
      list: sources.list.bind(sources),
      defaultProfile: sources.defaultProfile.bind(sources),
      ready: (_scope: typeof scope | undefined, signal: AbortSignal) => (ready ??= sources.ready(scope, signal)),
      ...(sources.isScopeReady ? { isScopeReady: sources.isScopeReady.bind(sources) } : {}),
    };
    const outcome = await resolveInitialProfile(
      managed.profiles.map(({ profile }) => profile),
      observedSources,
      {
        intent: declared === undefined ? { kind: 'unspecified' } : { kind: 'named', name: declared },
        scope,
        signal: input.signal,
        deadline,
        ...(input.invocation ? { invocation: input.invocation } : {}),
      },
    );
    const name = declared ?? outcome.resolvedProfile ?? outcome.warning?.requested;
    if (name !== undefined) {
      choice = {
        name,
        from:
          declared === undefined
            ? 'plugin'
            : managed.layerDefaults.repository === undefined
              ? 'personal'
              : 'repository',
      };
    }
    if (
      outcome.warning?.code === 'timeout' ||
      outcome.warning?.code === 'source-failed' ||
      (observedSources &&
        (await deadline.within((signal) => observedSources.ready(scope, signal))).status !== 'done') ||
      sources?.isScopeReady?.(scope) === false
    ) {
      readiness = 'unavailable';
    }
  } finally {
    deadline.dispose();
  }
  const byName = new Map<string, Entry>();
  for (const managedProfile of managed.profiles) {
    byName.set(managedProfile.profile.name, { kind: 'file', managed: managedProfile });
  }
  for (const { sourceId, profile } of sources?.listSourced(scope) ?? []) {
    if (!byName.has(profile.name)) byName.set(profile.name, { kind: 'source', sourceId, profile });
  }
  const entries = [...byName.values()].sort((left, right) => entryName(left).localeCompare(entryName(right)));
  return { entries, readiness, choice };
}

function summaryOf(entry: Entry, inspection: Inspection, defaultName: string | undefined): ManagementProfileSummary {
  const profile = entry.kind === 'file' ? entry.managed.profile : entry.profile;
  const identity = displayIdentity(profile);
  return {
    name: profile.name,
    ...(identity === undefined ? {} : { identity }),
    origin: originOf(entry),
    sourceId: entry.kind === 'file' ? FILE_PROFILE_SOURCE_ID : entry.sourceId,
    kind: entry.kind === 'file' ? entry.managed.origin.kind : 'contributed',
    isDefault: profile.name === defaultName,
    editableSections: inspection.editable,
    ...(inspection.readOnlyReason === undefined ? {} : { readOnlyReason: inspection.readOnlyReason }),
  };
}

/** The profiles an owner can manage here, with where each came from, whether it is the default, and what is editable. */
export async function listManagementCatalog(input: ManagementInput): Promise<ManagementCatalog> {
  const { entries, readiness, choice } = await collect(input);
  const profiles: ManagementProfileSummary[] = [];
  for (const entry of entries) profiles.push(summaryOf(entry, await inspectEntry(entry, input), choice?.name));
  let defaultRevision: string | undefined;
  if (input.includeDefaultRevision === true) {
    try {
      defaultRevision = await revisionOf(await targetText(input, await catalogTarget(input)));
    } catch {
      // Do not offer a write to an unsupported catalog target.
    }
  }
  return {
    profiles,
    default:
      choice === undefined ? null : { ...choice, available: entries.some((entry) => entryName(entry) === choice.name) },
    ...(defaultRevision === undefined ? {} : { defaultRevision }),
    readiness,
  };
}

/** The text cut at the cap without splitting a surrogate pair. */
function clip(text: string): Pick<ManagementPersonaText, 'text' | 'truncated'> {
  if (text.length <= PERSONA_TEXT_MAX_CHARS) return { text, truncated: false };
  let end = PERSONA_TEXT_MAX_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

const isPersonaLabel = (value: string): value is PersonaTextLabel =>
  (PERSONA_TEXT_LABELS as readonly string[]).includes(value);

/** A contributed persona without its first line, which names the source. Nothing else is stripped. */
function pluginPersona(profile: ContributedProfile): ManagementPersonaText[] {
  const header = `${personaPromptHeader(profile.persona)}\n\n`;
  const body = profile.personaPrompt.startsWith(header) ? profile.personaPrompt.slice(header.length) : '';
  return body ? [{ file: PLUGIN_PERSONA_LABEL, ...clip(body) }] : [];
}

async function personaOf(
  entry: Entry,
  inspection: Inspection,
  input: ManagementInput,
): Promise<ManagementPersonaText[]> {
  if (entry.kind === 'source') return pluginPersona(entry.profile);
  const { profile } = entry.managed;
  let files = inspection.files;
  if (files === undefined) {
    try {
      files = await readPersonaFilesAsync(
        input.fs,
        profile.personaRoot,
        profile.persona,
        input.context,
        input.path,
        profile.instructions,
      );
    } catch {
      return [];
    }
  }
  return files.flatMap(({ file, text }) => (text && isPersonaLabel(file) ? [{ file, ...clip(text) }] : []));
}

function canonicalPeriod(periodMs: number): string {
  for (const [unit, size] of WAKE_PERIOD_UNITS) if (periodMs % size === 0) return `${periodMs / size}${unit}`;
  return `${Math.round(periodMs / 60_000)}m`;
}

function wakeOf(profile: AgentProfile): ManagementWake | undefined {
  if (profile.wake === undefined) return undefined;
  const { periodMs, minPeriodMs, maxPeriodMs, prompt } = profile.wake;
  return {
    periodMs,
    period: canonicalPeriod(periodMs),
    ...(minPeriodMs === undefined ? {} : { minPeriodMs, minPeriod: canonicalPeriod(minPeriodMs) }),
    ...(maxPeriodMs === undefined ? {} : { maxPeriodMs, maxPeriod: canonicalPeriod(maxPeriodMs) }),
    ...(prompt === undefined ? {} : { prompt }),
  };
}

/** One profile in full for its owner. Environment values, bindings, secrets and paths are never read into it. */
export async function readManagementProfile(
  input: ManagementInput,
  name: string,
): Promise<ManagementProfileDetail | undefined> {
  const { entries, choice } = await collect(input);
  const entry = entries.find((candidate) => entryName(candidate) === name);
  if (entry === undefined) return undefined;
  const inspection = await inspectEntry(entry, input);
  const { identity: summaryIdentity, ...summary } = summaryOf(entry, inspection, choice?.name);
  const profile = entry.kind === 'file' ? entry.managed.profile : entry.profile;
  const { icon: _icon, ...identity } = summaryIdentity ?? {};
  const voice = profile.voice;
  const wake = wakeOf(profile);
  return {
    ...summary,
    ...(Object.keys(identity).length === 0 ? {} : { identity }),
    ...(voice === undefined || (voice.voice === undefined && voice.rate === undefined)
      ? {}
      : {
          voice: {
            ...(voice.voice === undefined ? {} : { voice: voice.voice }),
            ...(voice.rate === undefined ? {} : { rate: voice.rate }),
          },
        }),
    ...(profile.timezone === undefined ? {} : { timezone: profile.timezone }),
    ...(profile.preset === undefined ? {} : { preset: profile.preset }),
    ...(profile.domains === undefined ? {} : { domains: [...profile.domains] }),
    ...(profile.instructions === undefined ? {} : { instructions: profile.instructions }),
    ...(profile.model === undefined ? {} : { model: profile.model }),
    ...(profile.thinking === undefined ? {} : { thinking: profile.thinking }),
    ...(wake === undefined ? {} : { wake }),
    ...(profile.routines === undefined ? {} : { routines: profile.routines }),
    ...(profile.objectives === undefined ? {} : { objectives: profile.objectives }),
    envKeys: Object.keys(profile.env)
      .filter((key) => key.length <= ENV_KEY_MAX_CHARS)
      .sort()
      .slice(0, ENV_KEYS_MAX),
    persona: await personaOf(entry, inspection, input),
    revisions: inspection.revisions,
  };
}

export async function managementCatalogResponse(input: ManagementInput): Promise<Response> {
  return Response.json(await listManagementCatalog(input));
}

/** `?name=` names exactly one profile of this catalog. A bad or unknown name is answered without echoing it. */
export async function managementProfileResponse(input: ManagementInput, query: URLSearchParams): Promise<Response> {
  const names = query.getAll(MANAGEMENT_NAME_PARAMETER);
  const [name] = names;
  if (names.length !== 1 || name === undefined || name.length === 0 || name.length > PROFILE_NAME_QUERY_MAX_CHARS) {
    return Response.json({ error: 'Invalid profile name' }, { status: 400 });
  }
  const detail = await readManagementProfile(input, name);
  if (detail === undefined) return Response.json({ error: 'Unknown profile' }, { status: 404 });
  return Response.json(detail);
}

const MEMORY_REFUSALS: Readonly<Record<string, number>> = {
  'Memory not found': 404,
  'Memory changed since it was read': 409,
};

/**
 * Persona memory of one catalog profile, for its owner: GET lists (or `?query=` searches, `?id=` reads),
 * POST writes `{ title, body, id?, expectedRevision? }`, DELETE forgets `?id=&revision=`.
 * An unknown profile answers 404 so no memory is kept under a name the catalog does not hold.
 */
export async function managementMemoryResponse(
  input: ManagementInput,
  store: ProfileMemoryStore,
  method: string,
  body: unknown,
  query: URLSearchParams,
): Promise<Response> {
  const names = query.getAll(MANAGEMENT_NAME_PARAMETER);
  const [name] = names;
  if (names.length !== 1 || !name || name.length > PROFILE_NAME_QUERY_MAX_CHARS)
    return Response.json({ error: 'Invalid profile name' }, { status: 400 });
  const { entries, readiness } = await collect(input);
  if (!entries.some((entry) => entryName(entry) === name))
    return readiness === 'ready'
      ? Response.json({ error: 'Unknown profile' }, { status: 404 })
      : Response.json({ error: 'Profile storage unavailable' }, { status: 503 });
  try {
    if (method === 'GET') {
      const id = query.get('id');
      if (id !== null) {
        const entry = await store.read(name, id);
        return entry ? Response.json(entry) : Response.json({ error: 'Memory not found' }, { status: 404 });
      }
      const search = query.get('query');
      if (search !== null) return Response.json({ entries: await store.search(name, search, MEMORY_LIMIT_MAX) });
      return Response.json(await store.list(name, { cursor: query.get('cursor') ?? undefined }));
    }
    if (method === 'POST') {
      if (!Check(MemoryWriteSchema, body)) return Response.json({ error: 'Invalid memory' }, { status: 400 });
      return Response.json(await store.write(name, body));
    }
    const id = query.get('id');
    const revision = Number(query.get('revision') ?? Number.NaN);
    if (!id || !Number.isInteger(revision)) return Response.json({ error: 'Invalid memory' }, { status: 400 });
    await store.forget(name, id, revision);
    return new Response(null, { status: 204 });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    // The store throws plain errors: known refusals and its own input checks pass through, anything else is storage.
    const status = MEMORY_REFUSALS[message] ?? (/^(Memory|Invalid memory)\b/.test(message) ? 400 : 503);
    return Response.json({ error: status === 503 ? 'Profile memory unavailable' : message }, { status });
  }
}

const SCRIPT_REFUSALS = { invalid: 400, missing: 404, conflict: 409 } as const;

/** The playbook names `text` refers to, such as `@playbook:roles/social`, wherever the page draws them as links. */
function playbookReferences(text: string): string[] {
  return [...text.matchAll(/(?:^|\s)@playbook:([a-z0-9/_-]+)/gu)].map(([, reference]) => reference!);
}

/**
 * Reads or saves `playbooks/<reference>.md` of the workspace at `workspaceRoot`. Only a playbook the named file
 * profile refers to is reachable, and only as a plain file: a linked folder or file is refused. PUT runs inside the
 * host write queue.
 */
export async function managementPlaybookResponse(
  input: ManagementInput,
  workspaceRoot: string,
  method: string,
  body: unknown,
  query: URLSearchParams,
): Promise<Response> {
  const names = query.getAll(MANAGEMENT_NAME_PARAMETER);
  const references = query.getAll('reference');
  const [name] = names;
  const [reference] = references;
  if (names.length !== 1 || !name || name.length > PROFILE_NAME_QUERY_MAX_CHARS)
    return refuse(400, 'Invalid profile name');
  if (
    references.length !== 1 ||
    !reference ||
    reference.length > PLAYBOOK_REFERENCE_MAX_CHARS ||
    !PLAYBOOK_REFERENCE_PATTERN.test(reference)
  )
    return refuse(400, 'Invalid playbook reference');
  const { fs, context, path } = input;
  try {
    const profile = input.managed.profiles.find((managed) => managed.profile.name === name)?.profile;
    if (!profile) return refuse(404, 'Unknown profile');
    const files = await readPersonaFilesAsync(
      fs,
      profile.personaRoot,
      profile.persona,
      context,
      path,
      profile.instructions,
    );
    const instructions = files.find(({ file }) => file === 'AGENTS.md')?.raw ?? '';
    if (!playbookReferences(instructions).includes(reference)) return refuse(404, 'Playbook not found');
    const root = getOrThrow(await fs.canonicalPath(workspaceRoot, context));
    const filePath = path.join(root, 'playbooks', `${reference}.md`);
    const directory = await fs.canonicalPath(path.dirname(filePath), context);
    if (!directory.ok && directory.error.code === 'not_found') return refuse(404, 'Playbook not found');
    if (getOrThrow(directory) !== path.dirname(filePath)) return refuse(403, 'Playbook is not a workspace file');
    const text = await targetText(input, filePath);
    if (text === undefined) return refuse(404, 'Playbook not found');
    const revision = await revisionOf(text);
    if (method === 'GET')
      return Response.json({ reference, text, revision }, { headers: { 'Cache-Control': 'no-store' } });
    if (!Check(PlaybookWriteSchema, body)) return refuse(400, 'Invalid playbook');
    if (body.revision !== revision) return refuse(409, 'Playbook changed since it was read. Nothing was saved.');
    input.signal.throwIfAborted();
    if (body.text !== text) await writeFileAtomic(fs, filePath, body.text, context, path);
    return Response.json({ revision: await revisionOf(body.text) });
  } catch (error) {
    input.signal.throwIfAborted();
    return error instanceof EditRefused && error.status === 403
      ? refuse(403, 'Playbook is not a workspace file')
      : refuse(503, 'Profile storage unavailable');
  }
}

/**
 * Code-mode scripts of one catalog profile, repository ones included, for its owner. GET lists permanent and pending
 * scripts, or reads one with its code by `?script=` (and `&session=` when pending); POST promotes a pending script at
 * its reviewed revisions; DELETE discards or removes `?script=&revision=` (`&session=` for pending). Never runs code.
 */
export async function managementScriptsResponse(
  input: ManagementInput,
  store: ProfileScriptStore,
  method: string,
  body: unknown,
  query: URLSearchParams,
): Promise<Response> {
  const names = query.getAll(MANAGEMENT_NAME_PARAMETER);
  const [name] = names;
  if (names.length !== 1 || !name || name.length > PROFILE_NAME_QUERY_MAX_CHARS)
    return refuse(400, 'Invalid profile name');
  const { entries, readiness } = await collect(input);
  if (!entries.some((entry) => entryName(entry) === name))
    return readiness === 'ready' ? refuse(404, 'Unknown profile') : refuse(503, 'Profile storage unavailable');
  const script = query.get('script');
  const session = query.get('session') ?? undefined;
  if (['script', 'session', 'revision'].some((key) => query.getAll(key).length > 1))
    return refuse(400, 'Invalid script query');
  const place = { profile: name, session };
  try {
    if (method === 'GET') {
      const headers = { 'Cache-Control': 'no-store' };
      if (script === null) {
        if (session !== undefined) return refuse(400, 'Script name required');
        return Response.json(
          { permanent: await store.list({ profile: name }), pending: await store.pending(name) },
          { headers },
        );
      }
      const code = await store.read(place, script);
      if (code === undefined) return refuse(404, 'Script not found');
      // The same SHA-256 the store checks, so the revision read here promotes or removes this exact text.
      return Response.json({ name: script, revision: await revisionOf(code), session, code }, { headers });
    }
    if (method === 'POST') {
      if (!Check(ScriptPromoteSchema, body)) return refuse(400, 'Invalid script promotion');
      const { script: promoted, pendingRemoved } = await store.promote(
        {
          profile: name,
          session: body.session,
          name: body.script,
          pendingRevision: body.pendingRevision,
          permanentRevision: body.permanentRevision,
        },
        input.signal,
      );
      return Response.json({ ...promoted, pendingRemoved });
    }
    if (method !== 'DELETE') return refuse(405, 'Method not allowed');
    const revision = query.get('revision');
    if (!script || !Check(ScriptRevisionSchema, revision)) return refuse(400, 'Invalid script');
    await store.remove(place, script, revision, input.signal);
    return new Response(null, { status: 204 });
  } catch (error) {
    if (error instanceof ProfileScriptRefusal) return refuse(SCRIPT_REFUSALS[error.kind], error.message);
    input.signal.throwIfAborted();
    return refuse(503, 'Profile scripts unavailable');
  }
}

function refuse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

/**
 * The open sessions of one catalog profile, each with whether it is an assistant and its next Calendar check-in. A workspace
 * catalog sees only its own workspace's sessions.
 */
export async function managementStatusResponse(
  input: ManagementInput,
  activity: ProfileActivity | undefined,
  calendar: CalendarRootReader | undefined,
  query: URLSearchParams,
  readStatus?: (name: string) => Promise<readonly ManagementProfileSession[]>,
  wake?: WakeRootReader,
): Promise<Response> {
  const names = query.getAll(MANAGEMENT_NAME_PARAMETER);
  const [name] = names;
  if (names.length !== 1 || !name || name.length > PROFILE_NAME_QUERY_MAX_CHARS)
    return refuse(400, 'Invalid profile name');
  const { entries, readiness } = await collect(input);
  if (!entries.some((entry) => entryName(entry) === name))
    return readiness === 'ready' ? refuse(404, 'Unknown profile') : refuse(503, 'Profile storage unavailable');
  if (readStatus) return Response.json({ sessions: await readStatus(name) });
  if (!activity) return refuse(503, 'Profile activity unavailable');
  return Response.json({
    sessions: await profileSessionStatus(
      activity,
      calendar,
      name,
      input.workspaceId ?? input.scope?.workspaceId,
      undefined,
      wake,
    ),
  });
}

/**
 * Deletes a personal profile Po discovered in its own folder, then clears its persona memory. Called inside the
 * host write queue. Refuses the default (clear it first) and a profile an open session applies.
 */
export async function deleteManagementProfile(
  input: ManagementInput,
  store: ProfileMemoryStore | undefined,
  activity: ProfileActivity | undefined,
  query: URLSearchParams,
  /** Section revisions an approved delete reviewed; any that moved since refuses with 409. */
  expectedRevisions?: ManagementRevisions,
  hasPinnedUse?: (name: string) => Promise<boolean>,
  authorizeDelete?: () => Promise<Response | undefined>,
): Promise<Response> {
  const names = query.getAll(MANAGEMENT_NAME_PARAMETER);
  const [name] = names;
  if (names.length !== 1 || !name || name.length > PROFILE_NAME_QUERY_MAX_CHARS)
    return refuse(400, 'Invalid profile name');
  const { entries, readiness, choice } = await collect(input);
  if (!entries.some((entry) => entryName(entry) === name))
    return readiness === 'ready' ? refuse(404, 'Unknown profile') : refuse(503, 'Profile storage unavailable');
  const managed = input.managed.profiles.find(({ profile }) => profile.name === name);
  // ponytail: a profile listed by name in profiles.yaml is left to that file; Po only deletes folders it discovered.
  if (!managed || managed.origin.layer !== 'personal' || managed.origin.kind !== 'discovered')
    return refuse(403, 'Profile cannot be deleted here');
  if (choice?.name === name) return refuse(409, 'Profile is the default. Choose another default first.');
  if (!activity) return refuse(503, 'Profile storage unavailable');
  if (activity.sessions(name).length > 0) return refuse(409, 'Profile is in use by an open chat.');
  if (await hasPinnedUse?.(name)) return refuse(409, 'Profile is pinned by a session.');
  if (expectedRevisions) {
    const current = (await readManagementProfile(input, name))?.revisions ?? {};
    for (const [section, revision] of Object.entries(expectedRevisions))
      if (current[section as keyof ManagementRevisions] !== revision)
        return refuse(409, 'Profile changed since it was reviewed.');
  }
  let directory: string;
  try {
    directory = input.path.dirname(await personaTarget(input, managed, 'SOUL.md'));
  } catch {
    return refuse(403, 'Profile cannot be deleted here');
  }
  // Never the root that holds every discovered profile.
  const root = getOrThrow(await input.fs.canonicalPath(managed.profile.personaRoot, input.context));
  if (!isInside(input, root, directory) || directory === root) return refuse(403, 'Profile cannot be deleted here');
  // The directory scan may have waited on another object. Recheck the caller before deleting the profile itself.
  const denied = await authorizeDelete?.();
  if (denied) return denied;
  input.signal.throwIfAborted();
  await removePath(input.fs, directory, input.context);
  if (!store) return new Response(null, { status: 204 });
  try {
    for (let page = await store.list(name, { limit: MEMORY_LIMIT_MAX }); page.entries.length;) {
      for (const entry of page.entries) await store.forget(name, entry.id, entry.revision);
      page = await store.list(name, { limit: MEMORY_LIMIT_MAX });
    }
  } catch {
    // ponytail: the folder is gone but memory rows remain; a profile created later under this name would see them.
    return refuse(500, 'Profile deleted, but its memory could not be cleared.');
  }
  return new Response(null, { status: 204 });
}

/** profile.md with its front matter edited and, when `bio` is given, its body replaced. Undefined when unchanged. */
function identityText(
  text: string,
  { bio, name, voice }: Static<(typeof EditProfileSchema)['anyOf'][0]>['values'],
  avatarFile?: string,
): string | undefined {
  const edited =
    editPersonaFrontMatter(
      text,
      { ...(name !== undefined ? { name } : {}), ...(voice !== undefined ? { voice } : {}) },
      avatarFile,
    ) ?? text;
  if (bio === undefined) return edited === text ? undefined : edited;
  const { body } = parsePersonaFrontMatter(edited);
  if (!edited.endsWith(body)) throw new EditRefused({ status: 400 });
  const next = `${edited.slice(0, edited.length - body.length)}${bio === null ? '' : `${bio.trim()}\n`}`;
  return next === text ? undefined : next;
}

interface PlannedEdit {
  readonly avatar: { file: string; bytes: Uint8Array } | undefined;
  readonly resolveTarget: () => Promise<string>;
  readonly filePath: string;
  readonly before: string | undefined;
  readonly next: string | undefined;
  readonly isCatalog: boolean;
  readonly repository: boolean;
}

/** Package-private capability carried only on approved Help replay, never in editable JSON. */
export const ROUTINE_APPROVAL = Symbol('profile routine approval');

/** Validates one edit and computes the file it writes, without writing. */
async function planEdit(
  input: ManagementInput,
  edit: Static<typeof EditProfileSchema> | Static<typeof EditDefaultSchema>,
  query: URLSearchParams,
  externalDefault = false,
  routineApproval?: typeof ROUTINE_APPROVAL,
): Promise<PlannedEdit> {
  let resolveTarget: () => Promise<string>;
  let transform: (before: string | undefined, filePath: string) => string | undefined;
  let avatar: PlannedEdit['avatar'];
  let isCatalog = false;
  let repository = false;
  if ('profile' in edit) {
    if (input.managed.layerDefaults.repository !== undefined) throw new EditRefused({ status: 403 });
    if (edit.profile !== null && !externalDefault) {
      const { entries, readiness } = await collect(input);
      if (!entries.some((entry) => entryName(entry) === edit.profile))
        throw new EditRefused({ status: readiness === 'ready' ? 404 : 503 });
    }
    isCatalog = true;
    resolveTarget = () => catalogTarget(input);
    transform = (text, filePath) =>
      editDefaultProfileText(
        { text, filePath, baseDirectory: input.path.dirname(filePath), profile: edit.profile },
        input.path,
      );
  } else {
    const names = query.getAll(MANAGEMENT_NAME_PARAMETER);
    const [name] = names;
    if (names.length !== 1 || !name || name.length > PROFILE_NAME_QUERY_MAX_CHARS)
      throw new EditRefused({ status: 400 });
    const managed = input.managed.profiles.find(({ profile }) => profile.name === name);
    if (!managed) {
      const { entries, readiness } = await collect(input);
      if (entries.some((entry) => entryName(entry) === name)) throw new EditRefused({ status: 403 });
      throw new EditRefused({ status: readiness === 'ready' ? 404 : 503 });
    }
    repository = managed.origin.layer === 'repository';
    if (
      repository &&
      (edit.section !== 'settings' || edit.values.routines === undefined || routineApproval !== ROUTINE_APPROVAL)
    )
      throw new EditRefused({ status: 403 });
    const inspection = await inspectFileProfile(managed, input);
    if (!inspection.editable.includes(edit.section)) {
      // A removed SOUL.md was editable at the caller's previous revision.
      if (edit.section === 'persona' && inspection.files && !inspection.files.some(({ file }) => file === 'SOUL.md')) {
        throw new EditRefused({ status: 409 });
      }
      throw new EditRefused({ status: 403 });
    }
    if (edit.section === 'settings' && edit.values.routines !== undefined && routineApproval !== ROUTINE_APPROVAL)
      throw new EditRefused({ status: 403 });
    isCatalog = edit.section === 'settings' && managed.origin.kind === 'explicit';
    resolveTarget = () => sectionTarget(input, managed, edit.section);
    transform = (text, filePath) => {
      if (edit.section === 'settings') {
        if (isCatalog && text === undefined) throw new EditRefused({ status: 409 });
        return isCatalog && text !== undefined
          ? editProfileEntryText(
              {
                text,
                filePath,
                baseDirectory: input.path.dirname(filePath),
                name,
                edit: edit.values,
              },
              input.path,
            )
          : editProfileSidecarText({ text, name, edit: edit.values, preserveIdentity: repository });
      }
      const next = edit.section === 'identity' ? identityText(text ?? '', edit.values, avatar?.file) : edit.values.text;
      if (next === undefined || next === text) return undefined;
      const filename =
        edit.section === 'identity' ? 'profile.md' : edit.section === 'playbook' ? 'AGENTS.md' : 'SOUL.md';
      const body = filename === 'profile.md' ? parsePersonaFrontMatter(next).body : next;
      if (
        next.includes('\0') ||
        (!body.trim() && !inspection.files?.some((file) => file.file !== filename && file.text))
      ) {
        throw new EditRefused({ status: 400 });
      }
      return next;
    };
  }
  const filePath = await resolveTarget();
  const before = await targetText(input, filePath);
  if (repository && before === undefined) throw new EditRefused({ status: 409 });
  const revision =
    repository && before !== undefined ? await repositoryRevision(filePath, before) : await revisionOf(before);
  if (revision !== edit.revision) throw new EditRefused({ status: 409 });
  try {
    if ('section' in edit && edit.section === 'identity' && edit.values.avatarPngBase64) {
      const { bytes, dataUrl } = validateProfileAvatar(edit.values.avatarPngBase64);
      avatar = { bytes, file: `avatar-${await revisionOf(dataUrl)}.png` };
    }
    const next = transform(before, filePath);
    if (avatar && parsePersonaFrontMatter(next ?? before ?? '').frontMatter?.icon !== avatar.file)
      throw new EditRefused({ status: 400 });
    if (repository && before !== undefined && next !== undefined) {
      // Refuse legacy identity upgrades if the host still has the old config package.
      const name = input.path.basename(input.path.dirname(filePath));
      if (parseProfileSidecar(name, next).id !== parseProfileSidecar(name, before).id)
        throw new EditRefused({ status: 409 });
    }
    return { resolveTarget, filePath, before, next, isCatalog, repository, avatar };
  } catch (error) {
    if (error instanceof EditRefused) throw error;
    throw new EditRefused({ status: 400 });
  }
}

async function applyEdit(input: ManagementInput, plan: PlannedEdit): Promise<void> {
  const { fs, context, signal } = input;
  signal.throwIfAborted();
  if ((await plan.resolveTarget()) !== plan.filePath || (await targetText(input, plan.filePath)) !== plan.before)
    throw new EditRefused({ status: 409 });
  // Publish the image before its reference. Rollback restores the previous reference and bytes.
  if (plan.avatar && plan.next !== undefined) {
    const target = input.path.join(input.path.dirname(plan.filePath), plan.avatar.file);
    await writeFileAtomic(fs, target, plan.avatar.bytes, context, input.path);
  }
  if (plan.isCatalog) await commitGlobalProfileRootAsync(fs, plan, context, input.path);
  else if (plan.next !== undefined) await writeFileAtomic(fs, plan.filePath, plan.next, context, input.path);
}

/** Puts back what `applyEdit` wrote. */
async function undoEdit(input: ManagementInput, plan: PlannedEdit): Promise<void> {
  const { fs, context } = input;
  if (plan.isCatalog) {
    await commitGlobalProfileRootAsync(
      fs,
      { filePath: plan.filePath, before: plan.next, next: plan.before },
      context,
      input.path,
    );
  } else if (plan.next !== undefined) {
    if (plan.before === undefined) await removePath(fs, plan.filePath, context);
    else await writeFileAtomic(fs, plan.filePath, plan.before, context, input.path);
  }
}

function refusal(error: unknown): Response {
  const failure =
    error instanceof EditRefused
      ? error
      : new EditRefused({ status: error instanceof ProfileCatalogChangedError ? 409 : 503 });
  return Response.json({ error: failure.message }, { status: failure.status });
}

/** Called inside the host write queue, including create. Catalog commits also share the config writer's lock. */
export async function editManagementResponse(
  input: ManagementInput,
  edit: Static<typeof EditProfileSchema> | Static<typeof EditDefaultSchema>,
  query: URLSearchParams,
  externalDefault = false,
): Promise<Response> {
  try {
    const plan = await planEdit(input, edit, query, externalDefault);
    await applyEdit(input, plan);
    return Response.json({ revision: await revisionOf(plan.next ?? plan.before) });
  } catch (error) {
    return refusal(error);
  }
}

/**
 * Saves several sections of one profile together, inside the host write queue. Every revision is checked before
 * anything is written; when a later write fails, the sections already written are put back.
 */
export async function editManagementBatchResponse(
  input: ManagementInput,
  edits: readonly Static<typeof EditProfileSchema>[],
  query: URLSearchParams,
  routineApproval?: typeof ROUTINE_APPROVAL,
): Promise<Response> {
  try {
    if (
      edits.some(
        (edit) =>
          edit.section === 'settings' &&
          edit.values.routines !== undefined &&
          (edits.length !== 1 || Object.keys(edit.values).length !== 1),
      )
    )
      throw new EditRefused({ status: 400 });
    if (new Set(edits.map(({ section }) => section)).size !== edits.length) throw new EditRefused({ status: 400 });
    const plans: (PlannedEdit & { section: string })[] = [];
    for (const edit of edits)
      plans.push({ ...(await planEdit(input, edit, query, false, routineApproval)), section: edit.section });
    const applied: PlannedEdit[] = [];
    try {
      for (const plan of plans) {
        await applyEdit(input, plan);
        applied.push(plan);
      }
    } catch (error) {
      try {
        for (const plan of applied.reverse()) await undoEdit(input, plan);
      } catch {
        throw new EditRefused({ status: 500 });
      }
      throw error;
    }
    const revisions: Record<string, string> = {};
    for (const plan of plans) {
      const text = plan.next ?? plan.before;
      revisions[plan.section] =
        plan.repository && text !== undefined ? await repositoryRevision(plan.filePath, text) : await revisionOf(text);
    }
    return Response.json({ revisions });
  } catch (error) {
    return refusal(error);
  }
}
