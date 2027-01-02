import {
  createSerialRunner,
  getOrThrow,
  readTextIfExists,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';

import { ProfileCatalogChangedError } from '../../dataTypes/configErrors';
import type { ConfigPath } from '../../types/configPath';
import type { PersonaFrontMatter, ProfileExternalLink } from '../../types/profiles';
import { poConfigCandidates, readPoConfigSourcesAsync } from '../layeredConfig';
import { parsePersonaFrontMatter } from '../personaFrontMatter';
import { readPersonaIconAsync } from '../personaIcon';
import { editProfileExternalText } from '../profileEdit';
import {
  AGENTS_DIRECTORY,
  PERSONA_FILES,
  PERSONA_IDENTITY_FILE,
  PERSONA_INSTRUCTIONS_FILE,
  PROFILE_SIDECAR_FILE,
  PROFILES_FILE,
  assertPersonaFileInside,
  catalogDefaultProfile,
  catalogIdentityProvider,
  draftProfileEntry,
  emptyPersona,
  isPathInside,
  missingPersona,
  outsideAllowedRoot,
  parseProfileLayer,
  parseProfileSidecar,
  personaFileSection,
  personaPromptFromSections,
  presentationFrom,
  profileFromDraft,
  sidecarDiagnostic,
  sortProfiles,
  withProfileRoot,
  type AgentProfile,
  type PersonaPresentation,
  type ProfileConfigLayer,
  type ProfileDiagnostic,
  type ProfileIdentityProvider,
  type ProfileManagementCatalog,
  type ProfileOrigin,
  type ProfileSidecar,
} from './core';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

/** Profile reads over a FileSystem. */

const realPath = async (fs: FileSystem, target: string, context: IoContext): Promise<string> =>
  getOrThrow(await fs.canonicalPath(target, context));

const exists = async (fs: FileSystem, target: string, context: IoContext): Promise<boolean> =>
  getOrThrow(await fs.exists(target, context));

/** Whether a path is a directory once links are followed, as `statSync().isDirectory()`. */
async function isDirectory(fs: FileSystem, target: string, context: IoContext): Promise<boolean> {
  if (!(await exists(fs, target, context))) return false;
  const info = getOrThrow(await fs.fileInfo(await realPath(fs, target, context), context));
  return info.kind === 'directory';
}

async function readPersonaFrontMatter(
  path: ConfigPath,
  fs: FileSystem,
  personaRoot: string,
  personaDirectory: string,
  context: IoContext,
): Promise<PersonaFrontMatter | undefined> {
  try {
    const personaPath = await realPath(fs, path.join(personaRoot, personaDirectory), context);
    const filePath = path.join(personaPath, PERSONA_IDENTITY_FILE);
    if (!(await exists(fs, filePath, context))) return undefined;
    const text = await readTextIfExists(fs, await realPath(fs, filePath, context), context);
    return text === undefined ? undefined : parsePersonaFrontMatter(text).frontMatter;
  } catch {
    return undefined;
  }
}

async function readPersonaPresentation(
  path: ConfigPath,
  fs: FileSystem,
  personaRoot: string,
  personaDirectory: string,
  context: IoContext,
): Promise<PersonaPresentation> {
  const frontMatter = await readPersonaFrontMatter(path, fs, personaRoot, personaDirectory, context);
  if (!frontMatter) return {};
  const icon =
    frontMatter.icon === undefined
      ? undefined
      : await readPersonaIconAsync(fs, path.join(personaRoot, personaDirectory), frontMatter.icon, context, path);
  return presentationFrom(frontMatter, icon);
}

/** One persona file as read: its raw text, and the prompt text it contributes (profile.md without its identity block). */
export interface PersonaFileRead {
  /** The slot it fills: a configured instructions file reads as `AGENTS.md`. */
  file: string;
  raw: string;
  text: string;
}

/**
 * The persona files that exist, in prompt order. Each real path must stay inside the persona directory, so a file
 * link cannot import text from outside it. `instructions` names the file read for the `AGENTS.md` slot. Throws when the
 * persona directory or a named instructions file is missing, so a profile never runs without its configured text.
 */
export async function readPersonaFilesAsync(
  fs: FileSystem,
  personaRoot: string,
  personaDirectory: string,
  context: IoContext,
  path: ConfigPath,
  instructions?: string,
): Promise<PersonaFileRead[]> {
  const files: PersonaFileRead[] = [];
  const personaPath = await realPath(fs, path.join(personaRoot, personaDirectory), context);
  for (const file of PERSONA_FILES) {
    const configured = file === PERSONA_INSTRUCTIONS_FILE ? instructions : undefined;
    const source = configured ?? file;
    const filePath = path.join(personaPath, ...source.split('/'));
    if (!(await exists(fs, filePath, context))) {
      if (configured === undefined) continue;
      throw new Error(`Profile instructions file is missing from ${personaDirectory}: ${configured}`);
    }
    const realFilePath = await realPath(fs, filePath, context);
    assertPersonaFileInside(path, personaPath, realFilePath, personaDirectory, source);
    const raw = getOrThrow(await fs.readTextFile(realFilePath, context));
    files.push({ file, raw, text: personaFileSection(file, raw) });
  }
  return files;
}

const PLAYBOOKS_DIRECTORY = 'playbooks';
/** A whole line naming a shared playbook by its path under `playbooks/`, such as `@playbook:roles/social`. */
const PLAYBOOK_LINE = /^@playbook:([a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*)[ \t]*$/gmu;
const PLAYBOOK_FRONT_MATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u;

/**
 * Replaces each `@playbook:<name>` line with `<personaRoot>/playbooks/<name>.md`, one level deep and without its front
 * matter. Only a file that really lies in that folder is read. A playbook that cannot be read leaves a visible note, so
 * instructions are never dropped silently. Callers that show or edit a profile keep the reference instead.
 */
export async function expandPlaybooksAsync(
  fs: FileSystem,
  personaRoot: string,
  text: string,
  context: IoContext,
  path: ConfigPath,
): Promise<string> {
  const names = new Set([...text.matchAll(PLAYBOOK_LINE)].map(([, name]) => name!));
  if (names.size === 0) return text;
  const playbooks = new Map<string, string>();
  for (const name of names) {
    try {
      const directory = await realPath(fs, path.join(personaRoot, PLAYBOOKS_DIRECTORY), context);
      const filePath = await realPath(fs, path.join(directory, `${name}.md`), context);
      if (!isPathInside(path, directory, filePath)) continue;
      const raw = getOrThrow(await fs.readTextFile(filePath, context));
      playbooks.set(name, raw.replace(PLAYBOOK_FRONT_MATTER, '').trim());
    } catch {
      context.abortSignal?.throwIfAborted();
    }
  }
  return text.replace(
    PLAYBOOK_LINE,
    (_line, name: string) =>
      playbooks.get(name) ?? `> Playbook "${name}" could not be read from this workspace's playbooks folder.`,
  );
}

/** Whether the persona directory holds any prompt text. Discovery needs no playbook for that. */
async function hasPersonaText(
  fs: FileSystem,
  personaRoot: string,
  personaDirectory: string,
  context: IoContext,
  path: ConfigPath,
  instructions?: string,
): Promise<boolean> {
  return (await readPersonaFilesAsync(fs, personaRoot, personaDirectory, context, path, instructions)).some(
    ({ text }) => text,
  );
}

/** Builds the persona system-prompt block with its playbooks read in, or undefined when nothing is readable. */
export async function buildPersonaPromptAsync(
  fs: FileSystem,
  personaRoot: string,
  personaDirectory: string,
  context: IoContext,
  path: ConfigPath,
  instructions?: string,
): Promise<string | undefined> {
  const files = await readPersonaFilesAsync(fs, personaRoot, personaDirectory, context, path, instructions);
  const sections: string[] = [];
  for (const { text } of files)
    if (text) sections.push(await expandPlaybooksAsync(fs, personaRoot, text, context, path));
  return personaPromptFromSections(personaDirectory, sections);
}

async function parseProfile(
  path: ConfigPath,
  fs: FileSystem,
  personaRoot: string,
  configuredRoots: readonly string[],
  name: string,
  value: unknown,
  context: IoContext,
): Promise<AgentProfile> {
  const draft = draftProfileEntry(path, personaRoot, configuredRoots, name, value);
  if (!(await isDirectory(fs, draft.personaPath, context))) throw missingPersona(name, draft.persona);
  const realPersonaPath = await realPath(fs, draft.personaPath, context);
  let allowed = false;
  for (const root of draft.lexicalRoots) {
    if (isPathInside(path, await realPath(fs, root, context), realPersonaPath)) {
      allowed = true;
      break;
    }
  }
  if (!allowed) throw outsideAllowedRoot(name);
  const profile = profileFromDraft(
    draft,
    personaRoot,
    await readPersonaPresentation(path, fs, personaRoot, draft.persona, context),
  );
  if (!(await hasPersonaText(fs, personaRoot, draft.persona, context, path, profile.instructions))) {
    const declaresIdentity =
      (await readPersonaFrontMatter(path, fs, personaRoot, draft.persona, context)) !== undefined;
    throw emptyPersona(name, draft.persona, declaresIdentity);
  }
  return profile;
}

async function containsPersonaFile(
  path: ConfigPath,
  fs: FileSystem,
  directory: string,
  context: IoContext,
): Promise<boolean> {
  for (const file of PERSONA_FILES) {
    const info = await fs.fileInfo(path.join(directory, file), context);
    if (info.ok && info.value.kind === 'file') return true;
  }
  return false;
}

/** Reads the optional sidecar, which must be a regular file whose real path stays in the persona directory. */
async function readSidecar(
  path: ConfigPath,
  fs: FileSystem,
  name: string,
  realDirectory: string,
  context: IoContext,
): Promise<ProfileSidecar> {
  const filePath = path.join(realDirectory, PROFILE_SIDECAR_FILE);
  if (!(await exists(fs, filePath, context))) return { env: {} };
  const realFilePath = await realPath(fs, filePath, context);
  if (
    !isPathInside(path, realDirectory, realFilePath) ||
    getOrThrow(await fs.fileInfo(realFilePath, context)).kind !== 'file'
  ) {
    throw new Error(`Profile "${name}" ${PROFILE_SIDECAR_FILE} must be a file inside the persona directory`);
  }
  return parseProfileSidecar(name, getOrThrow(await fs.readTextFile(realFilePath, context)));
}

async function discoverProfile(
  path: ConfigPath,
  fs: FileSystem,
  directory: string,
  configuredRoot: string,
  personaRoot: string,
  diagnostics: ProfileDiagnostic[],
  context: IoContext,
): Promise<AgentProfile | undefined> {
  const hasPersonaFile = await containsPersonaFile(path, fs, directory, context);
  if (!hasPersonaFile && !(await exists(fs, path.join(directory, PROFILE_SIDECAR_FILE), context))) return undefined;
  const name = path.basename(directory);
  try {
    const realConfiguredRoot = await realPath(fs, configuredRoot, context);
    const realDirectory = await realPath(fs, directory, context);
    if (!isPathInside(path, realConfiguredRoot, realDirectory)) return undefined;
    const persona = path.relative(personaRoot, directory) || '.';
    let sidecar: ProfileSidecar;
    try {
      sidecar = await readSidecar(path, fs, name, realDirectory, context);
    } catch (error) {
      // A bad sidecar skips only this profile, visibly, rather than failing the catalog.
      if (hasPersonaFile) diagnostics.push(sidecarDiagnostic(path.join(directory, PROFILE_SIDECAR_FILE), name, error));
      return undefined;
    }
    try {
      if (!(await hasPersonaText(fs, personaRoot, persona, context, path, sidecar.instructions))) return undefined;
    } catch (error) {
      // Instructions the profile names but cannot be read are reported, never swapped for another file.
      if (sidecar.instructions !== undefined)
        diagnostics.push(sidecarDiagnostic(path.join(directory, PROFILE_SIDECAR_FILE), name, error));
      return undefined;
    }
    return {
      name,
      persona,
      personaRoot,
      ...sidecar,
      ...(await readPersonaPresentation(path, fs, personaRoot, persona, context)),
    };
  } catch {
    // Automatic discovery ignores unreadable or unsafe candidates; explicit entries remain fatal.
    return undefined;
  }
}

async function discoverProfileRoot(
  path: ConfigPath,
  fs: FileSystem,
  root: string,
  personaRoot: string,
  diagnostics: ProfileDiagnostic[],
  context: IoContext,
): Promise<AgentProfile[]> {
  if (!(await exists(fs, root, context))) {
    if (root === path.resolve(personaRoot, AGENTS_DIRECTORY)) return [];
    throw new Error(`Configured profile root is not a directory: ${root}`);
  }
  if (!(await isDirectory(fs, root, context))) throw new Error(`Configured profile root is not a directory: ${root}`);

  const rootProfile = await discoverProfile(path, fs, root, root, personaRoot, diagnostics, context);
  if (rootProfile) return [rootProfile];

  const directories = getOrThrow(await fs.listDir(root, context))
    .filter((entry) => entry.kind === 'directory')
    .sort((left, right) => left.name.localeCompare(right.name));
  const profiles: AgentProfile[] = [];
  for (const entry of directories) {
    const profile = await discoverProfile(
      path,
      fs,
      path.join(root, entry.name),
      root,
      personaRoot,
      diagnostics,
      context,
    );
    if (profile) profiles.push(profile);
  }
  return profiles;
}

async function readProfileLayers(
  path: ConfigPath,
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  homeDirectory: string,
  environment?: Parameters<typeof poConfigCandidates>[3],
): Promise<ProfileConfigLayer[]> {
  const sources = await readPoConfigSourcesAsync<unknown>(
    fs,
    PROFILES_FILE,
    repoRoot,
    context,
    homeDirectory,
    environment,
    path,
  );
  return sources.map((source) => parseProfileLayer(path, source));
}

/** The layer and kind of each winning name, filled as later declarations replace earlier ones. */
type WinningDeclarations = Map<string, { layer: ProfileConfigLayer; kind: ProfileOrigin['kind'] }>;

async function profilesFromLayers(
  path: ConfigPath,
  fs: FileSystem,
  layers: readonly ProfileConfigLayer[],
  context: IoContext,
  diagnostics: ProfileDiagnostic[] = [],
  winners?: WinningDeclarations,
): Promise<AgentProfile[]> {
  const byName = new Map<string, AgentProfile>();
  for (const layer of layers) {
    for (const root of layer.roots) {
      for (const profile of await discoverProfileRoot(path, fs, root, layer.baseDirectory, diagnostics, context)) {
        byName.set(profile.name, profile);
        winners?.set(profile.name, { layer, kind: 'discovered' });
      }
    }
  }
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer.entries)) {
      byName.set(name, await parseProfile(path, fs, layer.baseDirectory, layer.roots, name, value, context));
      winners?.set(name, { layer, kind: 'explicit' });
    }
  }
  return sortProfiles(byName);
}

/**
 * Loads profiles from the global and repository configs, repository last.
 *
 * Configured roots accumulate and inspect themselves or their direct-child
 * directories for persona files. Later discoveries replace earlier names, and
 * explicit entries replace discoveries. Legacy flat profile mappings remain
 * accepted as explicit entries.
 */
export async function loadProfilesAsync(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof poConfigCandidates>[3] | undefined,
  path: ConfigPath,
): Promise<AgentProfile[]> {
  return profilesFromLayers(
    path,
    fs,
    await readProfileLayers(path, fs, repoRoot, context, homeDirectory, environment),
    context,
  );
}

/** The profile catalog plus the name a launch starts on when the caller names none. */
export async function loadProfileCatalogAsync(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof poConfigCandidates>[3] | undefined,
  path: ConfigPath,
): Promise<{
  profiles: AgentProfile[];
  defaultProfile?: string;
  identityProvider?: ProfileIdentityProvider;
  diagnostics?: ProfileDiagnostic[];
}> {
  const layers = await readProfileLayers(path, fs, repoRoot, context, homeDirectory, environment);
  const diagnostics: ProfileDiagnostic[] = [];
  const profiles = await profilesFromLayers(path, fs, layers, context, diagnostics);
  const defaultProfile = catalogDefaultProfile(layers);
  const identityProvider = catalogIdentityProvider(layers);
  return {
    profiles,
    ...(defaultProfile === undefined ? {} : { defaultProfile }),
    ...(identityProvider === undefined ? {} : { identityProvider }),
    ...(diagnostics.length === 0 ? {} : { diagnostics }),
  };
}

/**
 * The same catalog as `loadProfileCatalogAsync`, with where each winner was declared and each layer's own default.
 * Precedence is unchanged: the winners are exactly the profiles `loadProfilesAsync` returns.
 *
 * A layer is `personal` when its file is the personal profiles.yaml and `repository` otherwise. Shadowed
 * definitions are not kept, so a profile that a later layer replaced reports only the layer that won.
 */
export async function loadProfileManagementCatalogAsync(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof poConfigCandidates>[3] | undefined,
  path: ConfigPath,
): Promise<ProfileManagementCatalog> {
  const discovery = await discoverProfilesAsync(fs, repoRoot, context, homeDirectory, environment, path);
  return discovery.management();
}

/** Scan once per revision. Optional management metadata can fail independently of profile resolution. */
export async function discoverProfilesAsync(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof poConfigCandidates>[3] | undefined,
  path: ConfigPath,
): Promise<{ profiles: AgentProfile[]; management: () => ProfileManagementCatalog }> {
  const layers = await readProfileLayers(path, fs, repoRoot, context, homeDirectory, environment);
  const diagnostics: ProfileDiagnostic[] = [];
  const winners: WinningDeclarations = new Map();
  const profiles = await profilesFromLayers(path, fs, layers, context, diagnostics, winners);
  const management = (): ProfileManagementCatalog => {
    const personalFile = poConfigCandidates(PROFILES_FILE, repoRoot, homeDirectory, environment, path)[0]?.filePath;
    if (personalFile === undefined) throw new Error('No personal profiles.yaml location');
    const layerName = (layer: ProfileConfigLayer): ProfileOrigin['layer'] =>
      layer.filePath === personalFile ? 'personal' : 'repository';
    const layerDefaults: ProfileManagementCatalog['layerDefaults'] = {};
    const layerLaunchGrants: {
      personal?: ProfileConfigLayer['launchGrants'];
      repository?: ProfileConfigLayer['launchGrants'];
    } = {};
    for (const layer of layers) {
      const name = layerName(layer);
      if (layer.defaultProfile !== undefined) layerDefaults[name] = layer.defaultProfile;
      if (layer.launchGrants !== undefined) layerLaunchGrants[name] = layer.launchGrants;
    }
    const defaultProfile = catalogDefaultProfile(layers);
    const identityProvider = catalogIdentityProvider(layers);
    const hasLaunchGrants = layerLaunchGrants.personal !== undefined || layerLaunchGrants.repository !== undefined;
    return {
      personalFile,
      profiles: profiles.map((profile) => {
        const winner = winners.get(profile.name);
        if (!winner) throw new Error(`Profile "${profile.name}" has no recorded declaration`);
        const browserGrants =
          layerName(winner.layer) === 'personal'
            ? profile.integration?.browserResources?.filter((name) =>
                winner.layer.browserGrants?.get(name)?.includes(profile.name),
              )
            : undefined;
        return {
          ...(browserGrants?.length ? { browserGrants: Object.freeze(browserGrants) } : {}),
          profile,
          origin: { layer: layerName(winner.layer), kind: winner.kind, declaringFile: winner.layer.filePath },
        };
      }),
      ...(defaultProfile === undefined ? {} : { defaultProfile }),
      layerDefaults,
      ...(hasLaunchGrants ? { launchGrants: Object.freeze(layerLaunchGrants) } : {}),
      ...(identityProvider === undefined ? {} : { identityProvider }),
      ...(diagnostics.length === 0 ? {} : { diagnostics }),
    };
  };
  return { profiles, management };
}

/** Resolves one selected profile and fails clearly when its name is unknown. */
export async function resolveProfileAsync(
  fs: FileSystem,
  repoRoot: string,
  name: string,
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof poConfigCandidates>[3] | undefined,
  path: ConfigPath,
): Promise<AgentProfile> {
  const profiles = await loadProfilesAsync(fs, repoRoot, context, homeDirectory, environment, path);
  const profile = profiles.find((candidate) => candidate.name === name);
  if (!profile) throw new Error(`Unknown profile: ${name}`);
  return profile;
}

export type ProfilePresenceStatus = 'absent' | 'present' | 'error';

/**
 * Checks whether a named profile still exists in the requested layer (or any layer),
 * distinguishing confirmed absence from an existing declaration/directory or IO error.
 */
export async function inspectProfilePresenceAsync(
  fs: FileSystem,
  repoRoot: string,
  name: string,
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof poConfigCandidates>[3] | undefined,
  layer: 'personal' | 'repository' | undefined,
  path: ConfigPath,
): Promise<ProfilePresenceStatus> {
  try {
    const layers = await readProfileLayers(path, fs, repoRoot, context, homeDirectory, environment);
    const personalFile = poConfigCandidates(PROFILES_FILE, repoRoot, homeDirectory, environment, path)[0]?.filePath;
    if (personalFile === undefined) return 'error';
    const matchingLayers =
      layer === undefined
        ? layers
        : layers.filter((entry) => (entry.filePath === personalFile ? 'personal' : 'repository') === layer);

    for (const entry of matchingLayers) {
      if (Object.hasOwn(entry.entries, name)) return 'present';
      for (const root of entry.roots) {
        if (!(await exists(fs, root, context))) {
          if (root === path.resolve(entry.baseDirectory, AGENTS_DIRECTORY)) continue;
          return 'error';
        }
        if (!(await isDirectory(fs, root, context))) return 'error';
        if (path.basename(root) === name) {
          for (const file of PERSONA_FILES) {
            if (await exists(fs, path.join(root, file), context)) return 'present';
          }
        }
        if (await exists(fs, path.join(root, name), context)) return 'present';
      }
    }
    return 'absent';
  } catch {
    return 'error';
  }
}

export async function listProfileNamesAsync(
  fs: FileSystem,
  repoRoot: string,
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof poConfigCandidates>[3] | undefined,
  path: ConfigPath,
): Promise<string[]> {
  return (await loadProfilesAsync(fs, repoRoot, context, homeDirectory, environment, path)).map(
    (profile) => profile.name,
  );
}

/** A pending change to the personal profiles.yaml, checked against the text it was computed from. */
export interface GlobalProfileRootPlan {
  readonly filePath: string;
  readonly before: string | undefined;
  readonly next: string | undefined;
}

const profileCatalogWrites = createSerialRunner();

/** Reads the personal profiles.yaml and computes the text that lists `root`. Throws when the file is invalid. */
export async function planGlobalProfileRootAsync(
  fs: FileSystem,
  homeDirectory: string,
  root: string,
  context: IoContext,
  environment: Parameters<typeof poConfigCandidates>[3] | undefined,
  path: ConfigPath,
): Promise<GlobalProfileRootPlan> {
  const [candidate] = poConfigCandidates(PROFILES_FILE, homeDirectory, homeDirectory, environment, path);
  if (!candidate) throw new Error('No personal profiles.yaml location');
  const before = await readTextIfExists(fs, candidate.filePath, context);
  return {
    filePath: candidate.filePath,
    before,
    next: withProfileRoot(path, before ?? '', candidate.filePath, candidate.baseDirectory, root),
  };
}

/** Writes a plan unless the file changed since it was read, which throws ProfileCatalogChangedError. */
export async function commitGlobalProfileRootAsync(
  fs: FileSystem,
  plan: GlobalProfileRootPlan,
  context: IoContext,
  path: ConfigPath,
): Promise<void> {
  await profileCatalogWrites.forKey(path.resolve(plan.filePath))(async () => {
    if ((await readTextIfExists(fs, plan.filePath, context)) !== plan.before)
      throw new ProfileCatalogChangedError({ filePath: plan.filePath });
    if (plan.next !== undefined) await writeFileAtomic(fs, plan.filePath, plan.next, context, path);
  });
}

/** Computes the SHA-256 hex revision token of a profile file, or `'absent'` when missing. */
export async function profileTextRevisionAsync(text: string | undefined): Promise<string> {
  if (text === undefined) return 'absent';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface WriteProfileExternalLinksInput {
  readonly personaDirectory: string;
  readonly name: string;
  /** Provider link updates: a link sets or replaces that provider entry; null removes it. */
  readonly external: Readonly<Record<string, ProfileExternalLink | null>>;
  /** Optional revision token from `profileTextRevisionAsync`; throws ProfileCatalogChangedError on mismatch. */
  readonly revision?: string;
  /** Optional exact prior text of `profile.yaml`; throws ProfileCatalogChangedError on mismatch. */
  readonly expectedText?: string;
  /** Optional ULID generator override; ignored when the sidecar already has an id. */
  readonly generateId?: () => string;
}

export interface WriteProfileExternalLinksResult {
  readonly filePath: string;
  readonly changed: boolean;
  readonly revision: string;
  readonly id?: string;
}

/**
 * Revision-checked atomic writer for non-secret `external` links in a profile's `profile.yaml` sidecar.
 * Assigns an immutable ULID `id` on first write and upgrades v1 sidecars to v2 without touching unrelated keys.
 */
export async function writeProfileExternalLinksAsync(
  fs: FileSystem,
  input: WriteProfileExternalLinksInput,
  context: IoContext,
  path: ConfigPath,
): Promise<WriteProfileExternalLinksResult> {
  const realDirectory = await realPath(fs, input.personaDirectory, context);
  const filePath = path.join(realDirectory, PROFILE_SIDECAR_FILE);
  return profileCatalogWrites.forKey(path.resolve(filePath))(async () => {
    if (await exists(fs, filePath, context)) {
      const realFilePath = await realPath(fs, filePath, context);
      if (
        !isPathInside(path, realDirectory, realFilePath) ||
        getOrThrow(await fs.fileInfo(realFilePath, context)).kind !== 'file'
      ) {
        throw new Error(`Profile "${input.name}" ${PROFILE_SIDECAR_FILE} must be a file inside the persona directory`);
      }
    }
    const before = await readTextIfExists(fs, filePath, context);
    if (Object.hasOwn(input, 'expectedText') && before !== input.expectedText) {
      throw new ProfileCatalogChangedError({ filePath });
    }
    if (input.revision !== undefined && (await profileTextRevisionAsync(before)) !== input.revision) {
      throw new ProfileCatalogChangedError({ filePath });
    }
    const next = editProfileExternalText({
      text: before,
      name: input.name,
      external: input.external,
      generateId: input.generateId,
    });
    if (next === undefined) {
      const parsed = before === undefined ? undefined : parseProfileSidecar(input.name, before);
      return {
        filePath,
        changed: false,
        revision: await profileTextRevisionAsync(before),
        ...(parsed?.id === undefined ? {} : { id: parsed.id }),
      };
    }
    await writeFileAtomic(fs, filePath, next, context, path);
    const parsed = parseProfileSidecar(input.name, next);
    return {
      filePath,
      changed: true,
      revision: await profileTextRevisionAsync(next),
      ...(parsed.id === undefined ? {} : { id: parsed.id }),
    };
  });
}

export {
  DEFAULT_PROFILE_IDENTITY_PROVIDER,
  PERSONA_FILES,
  PROFILE_IDENTITY_PROVIDERS,
  SIDECAR_VERSION,
  applyProfileEnvironment,
  generateProfileId,
  inlineProfile,
  isProfileId,
  parseIdentityProvider,
  parseLaunchGrants,
  parseProfileContent,
  parseProfileExternal,
  parseProfileExternalLink,
  parseProfileObjectives,
  parseProfileRoles,
  parseProfileRoutines,
  parseProfileSidecar,
  personaPromptHeader,
  profileSyncStatePath,
  replaceProfileEnvironment,
} from './core';
export type {
  AgentProfile,
  InlineProfileInput,
  ManagedProfile,
  ProfileDiagnostic,
  ProfileIdentityProvider,
  ProfileLaunchGrantRule,
  ProfileLaunchGrants,
  ProfileManagementCatalog,
  ProfileOrigin,
  ProfileObjective,
  ProfileRoutine,
  ProfileSettings,
  ProfileSidecar,
  ProfileWake,
} from './core';
