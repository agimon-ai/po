import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { type Path, Effect, Exit, Cause, Schedule, Schema } from 'effect';
import { parseDocument, stringify } from 'yaml';

import { SCAFFOLD_SETTINGS_FILE, SCAFFOLD_WORKSPACE_DIRECTORY } from '../../constants/scaffold';
import { ScaffoldLockedError } from '../../dataTypes/scaffoldAuthorityErrors';
import { ScaffoldReadError } from '../../dataTypes/ScaffoldReadError';
import { ScaffoldSetChangedError } from '../../dataTypes/ScaffoldSetChangedError';
import {
  scaffoldRevIdSchema,
  scaffoldSetDraftSchema,
  scaffoldSetId,
  scaffoldSettingsSchema,
} from '../../schemas/scaffoldInputs';
import type {
  ScaffoldAdmissionRecord,
  ScaffoldAuthority,
  ScaffoldDirectories,
  ScaffoldIdentity,
  ScaffoldLayerErrorCode,
  ScaffoldPreparedRemove,
  ScaffoldPreparedSave,
  ScaffoldSetBaseline,
  ScaffoldSetDraft,
  ScaffoldSetLayer,
  ScaffoldSetOrigin,
  ScaffoldSetSaveResult,
  ScaffoldSetScope,
  ScaffoldSetSource,
  ScaffoldSetView,
  ScaffoldTemplate,
  ScaffoldTemplateConflict,
  ScaffoldTemplateRemovalOutcome,
  ScaffoldTemplateReplacesRef,
} from '../../types/scaffold';
import {
  listScaffoldTemplates,
  parseScaffoldConfig,
  safeRelative,
  scaffoldIncludeSources,
  scaffoldYamlText,
  validateScaffoldDraftLiquid,
} from '../scaffoldTemplates';
import { createLocalScaffoldAuthority } from './localAuthority';
import type { ScaffoldLibrary, ScaffoldLibraryOptions, ScaffoldSetRef } from './type';

const READ_CONCURRENCY = 8;
const MAX_LISTED_FILES = 200;
const MAX_LISTED_DIRECTORIES = 100;
const DEFAULT_STALE_LOCK_MS = 5 * 60 * 1000;
/** Lowest first: each level's choice replaces the ones before it. */
const SCOPES: readonly ScaffoldSetScope[] = ['host', 'personal', 'workspace'];
/** Every origin, lowest first: the order `resolve` stacks candidates in. */
const ORIGINS: readonly ScaffoldSetOrigin[] = ['builtin', 'plugin', ...SCOPES];
const SCOPE_NAMES: Record<ScaffoldSetScope, string> = { host: 'Host', personal: 'Personal', workspace: 'Workspace' };
const ADMISSION_RECOVERY = 'Read with scaffoldAuthor.read and save through Help-mode approval.';

interface ScopeSettings {
  readonly disabled: Set<string>;
  readonly enabled: Set<string>;
}

interface Candidate {
  readonly source: ScaffoldSetSource;
  readonly sourceId: string;
  readonly origin: ScaffoldSetOrigin;
  readonly owner?: string;
  readonly path?: string;
  readonly root?: string;
  readonly revId?: string;
  readonly files?: readonly string[];
  readonly extends?: string;
  readonly templates: readonly ScaffoldTemplate[];
  readonly error?: string;
  readonly errorCode?: ScaffoldLayerErrorCode;
}

interface ResolvedTemplateEntry {
  readonly template: ScaffoldTemplate;
  readonly candidate: Candidate;
  readonly admitted: boolean;
  readonly admission?: ScaffoldAdmissionRecord;
}

interface ResolvedLogicalSet {
  readonly view: ScaffoldSetView;
  readonly baseCandidate: Candidate;
  readonly templates: ReadonlyMap<string, ResolvedTemplateEntry>;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const templateKey = (kind: 'boilerplate' | 'feature', name: string): string => `${kind}:${name}`;

const isStoredOrigin = (origin: ScaffoldSetOrigin): origin is ScaffoldSetScope =>
  origin === 'host' || origin === 'personal' || origin === 'workspace';

/** Text of a file, or `''` when it does not exist; other failures throw. */
async function readText(fs: FileSystem, file: string, signal?: AbortSignal): Promise<string> {
  const result = await fs.readTextFile(file, signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT);
  if (result.ok) return result.value;
  if (result.error.code === 'not_found') return '';
  throw new Error(`Failed to read ${file}: ${result.error.message}`, { cause: result.error });
}

async function exists(fs: FileSystem, target: string): Promise<boolean> {
  return getOrThrow(await fs.exists(target, BACKGROUND_CONTEXT));
}

/** SHA-256 of a set's files, path and text, in path order. */
export async function digestOfScaffoldFiles(files: Record<string, string>): Promise<string> {
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(entries)));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const sameBaseline = (a: ScaffoldSetBaseline, b: ScaffoldSetBaseline): boolean =>
  a.target === b.target && a.digest === b.digest && a.impact === b.impact;

/** The highest of these origins, or null. */
const highest = (origins: readonly ScaffoldSetOrigin[]): ScaffoldSetOrigin | null =>
  origins.reduce<ScaffoldSetOrigin | null>(
    (top, origin) => (top === null || ORIGINS.indexOf(origin) > ORIGINS.indexOf(top) ? origin : top),
    null,
  );

/**
 * Regular files below a set folder, relative and sorted. Symlinks are left out,
 * so a set read through this list cannot reach outside its folder. Bounded so a
 * stray folder cannot stall a listing.
 */
async function listFiles(
  path: Path.Path,
  fs: FileSystem,
  root: string,
  signal: AbortSignal,
  complete = false,
): Promise<string[]> {
  const files: string[] = [];
  const pending = [''];
  let directories = 0;
  while (pending.length > 0 && files.length < MAX_LISTED_FILES && directories < MAX_LISTED_DIRECTORIES) {
    signal.throwIfAborted();
    const relative = pending.shift()!;
    directories += 1;
    for (const entry of getOrThrow(
      await fs.listDir(path.join(root, relative), withAbortSignal(signal, BACKGROUND_CONTEXT)),
    )) {
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.kind === 'directory') pending.push(next);
      else if (entry.kind === 'file') files.push(next);
      else if (complete) throw new Error(`Template set folder contains non-regular entry "${next}".`);
    }
  }
  if (complete && (pending.length > 0 || files.length >= MAX_LISTED_FILES))
    throw new Error(
      `Template set folder inventory exceeds ${MAX_LISTED_FILES} files or ${MAX_LISTED_DIRECTORIES} folders.`,
    );
  return files.sort();
}

/** The library backed by the bundled sets, registered plugin sets, and host/personal/workspace folders. */
export function createScaffoldLibrary({
  path,
  fs,
  invocation,
  packaged,
  directories: configuredDirectories,
  workspaceRoot,
  identity: configuredIdentity,
  authority: configuredAuthority,
  registryGeneration,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  logger,
}: ScaffoldLibraryOptions): ScaffoldLibrary {
  const warn = (text: string): void => {
    if (logger) {
      logger.warn(text);
      return;
    }
    if (invocation) {
      void invocation
        .runExit(
          Effect.logWarning(text).pipe(
            Effect.annotateLogs({ 'service.name': 'po-scaffold' }),
            Effect.catchCause(() => Effect.void),
          ),
        )
        .catch(() => undefined);
    }
  };
  let fallbackAuthority: ScaffoldAuthority | undefined;
  const getAuthority = async (folders: ScaffoldDirectories): Promise<ScaffoldAuthority> => {
    if (configuredAuthority) return configuredAuthority;
    if (!fallbackAuthority) {
      const baseDir =
        folders.host ??
        folders.personal ??
        (workspaceRoot ? path.join(workspaceRoot, SCAFFOLD_WORKSPACE_DIRECTORY) : '/tmp/po-scaffold');
      fallbackAuthority = createLocalScaffoldAuthority({
        path,
        fs,
        stateRoot: path.join(baseDir, '.po-scaffold-authority'),
      });
    }
    return fallbackAuthority;
  };

  const directories = async (signal: AbortSignal): Promise<ScaffoldDirectories> =>
    (await configuredDirectories?.(signal)) ?? {};

  const resolveIdentity = async (signal: AbortSignal): Promise<ScaffoldIdentity | undefined> =>
    configuredIdentity ? await configuredIdentity(signal) : undefined;

  const tenantKeyFor = (scope: ScaffoldSetScope, identity: ScaffoldIdentity | undefined, strict: boolean): string => {
    if (scope === 'host') {
      if (identity?.orgId) return `host:${identity.orgId}`;
      if (strict) throw new Error('scaffold_scope_unavailable: Host identity is unavailable.');
      return 'host:local-host';
    }
    if (scope === 'personal') {
      if (identity?.profileId) return `personal:${identity.profileId}`;
      if (strict) throw new Error('scaffold_scope_unavailable: Personal identity is unavailable.');
      return 'personal:local-personal';
    }
    if (identity?.workspaceId) return `workspace:${identity.workspaceId}`;
    if (strict) throw new Error('scaffold_scope_unavailable: Workspace identity is unavailable.');
    return `workspace:${workspaceRoot ?? 'local-workspace'}`;
  };

  const domainKeyFor = (identity: ScaffoldIdentity | undefined, scope: ScaffoldSetScope): string =>
    scope === 'personal' && identity?.accountScoped && identity.profileId
      ? 'account:' + identity.profileId
      : identity?.orgId
        ? `org:${identity.orgId}`
        : 'local-host';

  const directoryOf = (folders: ScaffoldDirectories, scope: ScaffoldSetScope): string | undefined =>
    scope === 'workspace'
      ? workspaceRoot
        ? path.join(workspaceRoot, SCAFFOLD_WORKSPACE_DIRECTORY)
        : undefined
      : folders[scope];

  const requireDirectory = (folders: ScaffoldDirectories, scope: ScaffoldSetScope): string => {
    const directory = directoryOf(folders, scope);
    if (!directory)
      throw new Error(`scaffold_scope_unavailable: ${SCOPE_NAMES[scope]} template sets are unavailable here.`);
    return directory;
  };

  const readSettingsFile = async (
    authority: ScaffoldAuthority,
    folders: ScaffoldDirectories,
    identity: ScaffoldIdentity | undefined,
    scope: ScaffoldSetScope,
    signal: AbortSignal,
  ): Promise<ScopeSettings> => {
    const directory = directoryOf(folders, scope);
    if (!directory) return { disabled: new Set(), enabled: new Set() };
    if (authority.readSettings) {
      const tenantKey = tenantKeyFor(scope, identity, configuredIdentity !== undefined);
      const map = await authority.readSettings({ tenantKey, scope }, signal);
      const disabled = new Set<string>();
      const enabled = new Set<string>();
      if (map) {
        for (const [id, flag] of Object.entries(map)) {
          if (flag) enabled.add(id);
          else disabled.add(id);
        }
      }
      return { disabled, enabled };
    }
    const text = await readText(fs, path.join(directory, SCAFFOLD_SETTINGS_FILE));
    if (text === '') return { disabled: new Set(), enabled: new Set() };
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(`Invalid ${scope} scaffold settings.json.`);
    }
    const parsed = Schema.decodeUnknownResult(scaffoldSettingsSchema)(raw);
    if (parsed._tag === 'Failure') throw new Error(`Invalid ${scope} scaffold settings.json.`);
    return { disabled: new Set(parsed.success.disabled), enabled: new Set(parsed.success.enabled) };
  };

  const allSettings = async (
    authority: ScaffoldAuthority,
    folders: ScaffoldDirectories,
    identity: ScaffoldIdentity | undefined,
    signal: AbortSignal,
  ): Promise<ScopeSettings[]> =>
    Promise.all(SCOPES.map((scope) => readSettingsFile(authority, folders, identity, scope, signal)));

  /** Fold settings lowest first: a level turns a set off or back on for itself and levels above until another changes it. */
  const choice = (levels: readonly ScopeSettings[], id: string): boolean => {
    let enabled = true;
    for (const settings of levels) {
      if (settings.disabled.has(id)) enabled = false;
      else if (settings.enabled.has(id)) enabled = true;
    }
    return enabled;
  };

  const folderSource = (
    root: string,
    files: readonly string[],
    id: string,
    label: string,
    description: string,
  ): ScaffoldSetSource => {
    const listed = new Set(files);
    return {
      id,
      label,
      description,
      readTemplate: async (file) => {
        const relative = safeRelative(file, 'Template file');
        return listed.has(relative) ? await readText(fs, path.join(root, relative)) : '';
      },
    };
  };

  const snapshotSource = (
    id: string,
    label: string,
    description: string,
    fileMap: ReadonlyMap<string, string>,
  ): ScaffoldSetSource => ({
    id,
    label,
    description,
    readTemplate: async (file) => {
      const relative = safeRelative(file, 'Template file');
      return fileMap.get(relative) ?? '';
    },
  });

  const runRead = async <A>(
    host: NonNullable<ScaffoldLibraryOptions['invocation']>,
    program: Effect.Effect<A, ScaffoldReadError | ScaffoldLockedError>,
    signal: AbortSignal,
  ): Promise<A> => {
    const exit = await host.runExit(program, { signal });
    if (Exit.isSuccess(exit)) return exit.value;
    signal.throwIfAborted();
    const squashed = Cause.squash(exit.cause);
    if (squashed instanceof ScaffoldReadError) {
      throw squashed.cause instanceof Error
        ? squashed.cause
        : new Error(message(squashed.cause), { cause: squashed.cause });
    }
    throw squashed;
  };

  const read = <A>(operation: (signal: AbortSignal) => Promise<A>) =>
    Effect.tryPromise({
      try: operation,
      catch: (cause) => new ScaffoldReadError({ cause }),
    });

  const inventory = async (root: string, signal: AbortSignal) => {
    if (!getOrThrow(await fs.exists(root, withAbortSignal(signal, BACKGROUND_CONTEXT)))) return undefined;
    return listFiles(path, fs, root, signal, true);
  };

  const snapshot = (root: string) =>
    Effect.gen(function* () {
      const names = yield* read((signal) => inventory(root, signal));
      if (!names) return undefined;
      const entries = yield* Effect.forEach(
        names,
        (file) => read(async (signal) => [file, await readText(fs, path.join(root, file), signal)] as const),
        { concurrency: READ_CONCURRENCY },
      );
      return Object.fromEntries(entries);
    });

  const readSet = async (root: string, signal: AbortSignal): Promise<Record<string, string> | undefined> => {
    if (invocation) return runRead(invocation, snapshot(root), signal);
    const names = await inventory(root, signal);
    if (!names) return undefined;
    const files: Record<string, string> = {};
    for (const file of names) {
      signal.throwIfAborted();
      files[file] = await readText(fs, path.join(root, file), signal);
    }
    return files;
  };

  const readSetWithRetry = async (root: string, signal: AbortSignal): Promise<Record<string, string>> => {
    if (!invocation) {
      throw new Error('Scaffold retry requires an admitted PoInvocation.');
    }
    const available = snapshot(root).pipe(
      Effect.flatMap((files) =>
        files
          ? Effect.succeed(files)
          : Effect.fail(
              new ScaffoldLockedError({
                message: 'scaffold_locked: Template set is temporarily unavailable during save.',
              }),
            ),
      ),
      Effect.retry({ times: 2, schedule: Schedule.exponential(25) }),
    );
    return runRead(invocation, available, signal);
  };

  const userSets = async (
    authority: ScaffoldAuthority,
    folders: ScaffoldDirectories,
    identity: ScaffoldIdentity | undefined,
    scope: ScaffoldSetScope,
    signal: AbortSignal,
  ): Promise<Candidate[]> => {
    const directory = directoryOf(folders, scope);
    if (!directory || !(await exists(fs, directory))) return [];
    const usesPointers = authority.readPointer !== undefined && authority.pointerScopes?.includes(scope) === true;

    const candidateNames = new Set<string>();
    const flatNames = new Set<string>();
    for (const entry of getOrThrow(await fs.listDir(directory, BACKGROUND_CONTEXT))) {
      signal.throwIfAborted();
      if (entry.kind === 'directory' && Schema.is(scaffoldSetId)(entry.name)) {
        candidateNames.add(entry.name);
        flatNames.add(entry.name);
      }
    }
    if (usesPointers) {
      const revsDir = path.join(directory, '_revs');
      if (await exists(fs, revsDir)) {
        for (const entry of getOrThrow(await fs.listDir(revsDir, BACKGROUND_CONTEXT))) {
          signal.throwIfAborted();
          if (entry.kind === 'directory' && Schema.is(scaffoldSetId)(entry.name)) {
            candidateNames.add(entry.name);
          }
        }
      }
    }

    const candidate = async (name: string, signal: AbortSignal): Promise<Candidate | undefined> => {
      signal.throwIfAborted();
      let root = path.join(directory, name);
      let revId: string | undefined;
      if (usesPointers && authority.readPointer) {
        const tenantKey = tenantKeyFor(scope, identity, configuredIdentity !== undefined);
        const pointer = await authority.readPointer({ tenantKey, scope, sourceId: name }, signal);
        if (pointer?.deleted) return undefined;
        if (pointer) {
          revId = Schema.decodeUnknownSync(scaffoldRevIdSchema)(pointer.revId);
          root = path.join(directory, '_revs', name, revId);
        } else if (!flatNames.has(name)) {
          // Staged/unpublished _revs entry without an active pointer stays hidden until commit.
          return undefined;
        }
      }

      const where = scope === 'workspace' ? `${SCAFFOLD_WORKSPACE_DIRECTORY}/${name}` : root;
      try {
        const files = await listFiles(path, fs, root, signal);
        // Through the regular-file list like every template, so a symlinked scaffold.yaml is never followed.
        const yaml = files.includes('scaffold.yaml')
          ? await readText(fs, path.join(root, 'scaffold.yaml'), signal)
          : '';
        const config = parseScaffoldConfig(yaml, where);
        const templates = listScaffoldTemplates(config).map((t) => ({
          ...t,
          sourceId: name,
          origin: scope,
        }));
        return {
          source: folderSource(root, files, name, config.label ?? name, config.description ?? ''),
          sourceId: name,
          origin: scope,
          path: where,
          root,
          ...(revId === undefined ? {} : { revId }),
          files,
          ...(config.extends === undefined ? {} : { extends: config.extends }),
          templates,
        };
      } catch (error) {
        // Per-candidate read isolation: a broken folder never breaks sibling sets.
        const errMsg = message(error);
        const errorCode: ScaffoldLayerErrorCode = errMsg.includes('duplicate_template_name')
          ? 'duplicate_template_name'
          : 'invalid_manifest';
        return {
          source: folderSource(root, [], name, name, ''),
          sourceId: name,
          origin: scope,
          path: where,
          root,
          ...(revId === undefined ? {} : { revId }),
          files: [],
          templates: [],
          error: errMsg,
          errorCode,
        };
      }
    };
    const names = [...candidateNames].sort();
    if (invocation) {
      const results = await runRead(
        invocation,
        Effect.forEach(names, (name) => read((signal) => candidate(name, signal)), { concurrency: READ_CONCURRENCY }),
        signal,
      );
      return results.filter((item) => item !== undefined);
    }
    const candidates: Candidate[] = [];
    for (const name of names) {
      const item = await candidate(name, signal);
      if (item) candidates.push(item);
    }
    return candidates;
  };

  /** Every candidate in precedence order, lowest first, with each level's settings. */
  const collect = async (signal: AbortSignal) => {
    const folders = await directories(signal);
    const identity = await resolveIdentity(signal);
    const authority = await getAuthority(folders);
    const levels = await allSettings(authority, folders, identity, signal);
    const ordered: Candidate[] = [];
    for (const set of packaged()) {
      signal.throwIfAborted();
      try {
        const yaml = scaffoldYamlText(await set.source.readTemplate('scaffold.yaml'), set.source.label);
        const config = parseScaffoldConfig(yaml, set.source.label);
        const templates = listScaffoldTemplates(config).map((t) => ({
          ...t,
          sourceId: set.source.id,
          origin: set.origin,
          owner: set.owner,
        }));
        ordered.push({
          source: set.source,
          sourceId: set.source.id,
          origin: set.origin,
          owner: set.owner,
          ...(config.extends === undefined ? {} : { extends: config.extends }),
          templates,
        });
      } catch (error) {
        const errMsg = message(error);
        const errorCode: ScaffoldLayerErrorCode = errMsg.includes('duplicate_template_name')
          ? 'duplicate_template_name'
          : 'invalid_manifest';
        ordered.push({
          source: set.source,
          sourceId: set.source.id,
          origin: set.origin,
          owner: set.owner,
          templates: [],
          error: errMsg,
          errorCode,
        });
      }
    }
    for (const scope of SCOPES) {
      ordered.push(...(await userSets(authority, folders, identity, scope, signal)));
    }
    return { folders, identity, authority, levels, ordered };
  };

  const checkAdmission = async (
    authority: ScaffoldAuthority,
    identity: ScaffoldIdentity | undefined,
    candidate: Candidate,
    signal: AbortSignal,
  ): Promise<
    | { readonly status: 'admitted'; readonly record: ScaffoldAdmissionRecord; readonly files: Record<string, string> }
    | { readonly status: 'unadmitted' }
    | { readonly status: 'unavailable'; readonly error: string }
  > => {
    if (!isStoredOrigin(candidate.origin) || !candidate.root) return { status: 'unadmitted' };
    try {
      const tenantKey = tenantKeyFor(candidate.origin, identity, configuredIdentity !== undefined);
      const record = await authority.readAdmission(
        { tenantKey, scope: candidate.origin, sourceId: candidate.sourceId },
        signal,
      );
      if (!record) return { status: 'unadmitted' };
      if (candidate.revId !== undefined && record.revId !== undefined && record.revId !== candidate.revId) {
        return { status: 'unadmitted' };
      }
      const files = await readSetWithRetry(candidate.root, signal);
      const digest = await digestOfScaffoldFiles(files);
      if (digest !== record.contentDigest) return { status: 'unadmitted' };
      return { status: 'admitted', record, files };
    } catch (error) {
      signal.throwIfAborted();
      return { status: 'unavailable', error: message(error) };
    }
  };

  const resolve = async (signal: AbortSignal): Promise<Map<string, ResolvedLogicalSet>> => {
    const { folders, identity, authority, levels, ordered } = await collect(signal);
    const personal = folders.personal !== undefined;

    const fullCandidates = ordered.filter((c) => c.extends === undefined);
    const extendingCandidates = ordered.filter((c) => c.extends !== undefined);

    // Phase 1: Resolve base (full) sets with built-in protection and full-set reset admission.
    interface BaseState {
      candidate: Candidate;
      overrides?: ScaffoldSetOrigin;
      layers: ScaffoldSetLayer[];
      admitted: boolean;
      admission?: ScaffoldAdmissionRecord;
    }
    const baseSets = new Map<string, BaseState>();

    for (const candidate of fullCandidates) {
      const id = candidate.sourceId;
      const existing = baseSets.get(id);
      const enabled = choice(levels, id);
      const hostEnabled = personal ? choice(levels.slice(0, 1), id) : undefined;

      if (!existing) {
        const layer: ScaffoldSetLayer = {
          sourceId: id,
          origin: candidate.origin,
          ...(candidate.owner === undefined ? {} : { owner: candidate.owner }),
          ...(candidate.path === undefined ? {} : { path: candidate.path }),
          mode: 'base',
          enabled,
          ...(hostEnabled === undefined ? {} : { hostEnabled }),
          templates: candidate.templates.map((t) => templateKey(t.kind, t.name)),
          ...(candidate.error === undefined ? {} : { error: candidate.error }),
          ...(candidate.errorCode === undefined ? {} : { errorCode: candidate.errorCode }),
        };
        baseSets.set(id, { candidate, layers: [layer], admitted: false });
        continue;
      }

      // Built-in protection: plugin full sets cannot shadow built-in set IDs.
      if (candidate.origin === 'plugin' && existing.candidate.origin === 'builtin') {
        existing.layers.push({
          sourceId: id,
          origin: candidate.origin,
          ...(candidate.owner === undefined ? {} : { owner: candidate.owner }),
          mode: 'replace-set',
          enabled: false,
          ...(hostEnabled === undefined ? {} : { hostEnabled }),
          templates: [],
          error: `Plugin set "${id}" cannot shadow built-in set "${id}".`,
          errorCode: 'builtin_shadow_forbidden',
        });
        continue;
      }

      // Stored full-set reset requires a valid admission record when shadowing any lower-rank set.
      if (isStoredOrigin(candidate.origin)) {
        if (candidate.error) {
          existing.layers.push({
            sourceId: id,
            origin: candidate.origin,
            ...(candidate.path === undefined ? {} : { path: candidate.path }),
            mode: 'replace-set',
            enabled: false,
            ...(hostEnabled === undefined ? {} : { hostEnabled }),
            templates: [],
            error: candidate.error,
            errorCode: candidate.errorCode ?? 'invalid_manifest',
          });
          continue;
        }
        const admission = await checkAdmission(authority, identity, candidate, signal);
        if (admission.status !== 'admitted') {
          existing.layers.push({
            sourceId: id,
            origin: candidate.origin,
            ...(candidate.path === undefined ? {} : { path: candidate.path }),
            mode: 'replace-set',
            enabled: false,
            ...(hostEnabled === undefined ? {} : { hostEnabled }),
            templates: [],
            error:
              admission.status === 'unavailable'
                ? admission.error
                : `Stored full-set reset "${id}" is not admitted; lower-rank set remains active.`,
            errorCode: admission.status === 'unavailable' ? 'admission_store_unavailable' : 'replaces_unadmitted',
            ...(admission.status === 'unadmitted' ? { recoveryAction: ADMISSION_RECOVERY } : {}),
          });
          continue;
        }
        existing.layers.push({
          sourceId: id,
          origin: candidate.origin,
          ...(candidate.path === undefined ? {} : { path: candidate.path }),
          mode: 'replace-set',
          enabled,
          ...(hostEnabled === undefined ? {} : { hostEnabled }),
          templates: candidate.templates.map((t) => templateKey(t.kind, t.name)),
        });
        existing.overrides = existing.candidate.origin;
        existing.candidate = candidate;
        existing.admitted = true;
        existing.admission = admission.record;
        continue;
      }

      // Non-stored higher-rank replacement (e.g. plugin over plugin would be prevented by registry, but keep deterministic).
      existing.layers.push({
        sourceId: id,
        origin: candidate.origin,
        ...(candidate.owner === undefined ? {} : { owner: candidate.owner }),
        mode: 'replace-set',
        enabled,
        ...(hostEnabled === undefined ? {} : { hostEnabled }),
        templates: candidate.templates.map((t) => templateKey(t.kind, t.name)),
      });
      existing.overrides = existing.candidate.origin;
      existing.candidate = candidate;
      existing.admitted = false;
      existing.admission = undefined;
    }

    // Phase 2: Deduplicate stored overlays sharing the same sourceId across scopes (higher rank wins).
    const highestStoredOverlay = new Map<string, Candidate>();
    for (const candidate of extendingCandidates) {
      if (isStoredOrigin(candidate.origin)) {
        const prev = highestStoredOverlay.get(candidate.sourceId);
        if (!prev || ORIGINS.indexOf(candidate.origin) > ORIGINS.indexOf(prev.origin)) {
          highestStoredOverlay.set(candidate.sourceId, candidate);
        }
      }
    }
    const activeExtending = extendingCandidates.filter(
      (c) => !isStoredOrigin(c.origin) || highestStoredOverlay.get(c.sourceId) === c,
    );

    // Phase 3: Group extending layers by targetSetId, handling self-extension, collisions, and missing targets.
    const extensionsByTarget = new Map<string, Candidate[]>();
    const inertViews = new Map<string, ResolvedLogicalSet>();

    for (const candidate of activeExtending) {
      const targetId = candidate.extends!;
      const enabled = choice(levels, candidate.sourceId);
      const hostEnabled = personal ? choice(levels.slice(0, 1), candidate.sourceId) : undefined;

      let invalidCode: ScaffoldLayerErrorCode | undefined;
      let invalidMessage: string | undefined;
      if (targetId === candidate.sourceId) {
        invalidCode = 'invalid_manifest';
        invalidMessage = `Template set "${candidate.sourceId}" cannot extend itself.`;
      } else if (baseSets.has(candidate.sourceId)) {
        invalidCode = 'extends_id_collides_with_set';
        invalidMessage = `Extending set "${candidate.sourceId}" collides with full template set "${candidate.sourceId}".`;
      }

      if (invalidCode || !baseSets.has(targetId)) {
        const layer: ScaffoldSetLayer = {
          sourceId: candidate.sourceId,
          origin: candidate.origin,
          ...(candidate.owner === undefined ? {} : { owner: candidate.owner }),
          ...(candidate.path === undefined ? {} : { path: candidate.path }),
          mode: 'extend',
          enabled,
          ...(hostEnabled === undefined ? {} : { hostEnabled }),
          templates: [],
          ...(invalidMessage ? { error: invalidMessage } : {}),
          ...(invalidCode ? { errorCode: invalidCode } : {}),
        };
        const view: ScaffoldSetView = {
          id: candidate.sourceId,
          label: candidate.source.label,
          description: candidate.source.description,
          origin: candidate.origin,
          ...(candidate.owner === undefined ? {} : { owner: candidate.owner }),
          ...(candidate.path === undefined ? {} : { path: candidate.path }),
          enabled,
          ...(hostEnabled === undefined ? {} : { hostEnabled }),
          templates: [],
          ...(candidate.files === undefined ? {} : { files: candidate.files }),
          ...(invalidMessage ? { error: invalidMessage } : {}),
          extends: targetId,
          layers: [layer],
        };
        inertViews.set(candidate.sourceId, {
          view,
          baseCandidate: candidate,
          templates: new Map(),
        });
        continue;
      }

      const list = extensionsByTarget.get(targetId) ?? [];
      list.push(candidate);
      extensionsByTarget.set(targetId, list);
    }

    // Phase 4: Compose base sets + extending layers deterministically.
    const resolved = new Map<string, ResolvedLogicalSet>();

    for (const [setId, base] of baseSets.entries()) {
      const activeTemplates = new Map<string, ResolvedTemplateEntry>();
      for (const t of base.candidate.templates) {
        activeTemplates.set(templateKey(t.kind, t.name), {
          template: t,
          candidate: base.candidate,
          admitted: base.admitted,
          ...(base.admission === undefined ? {} : { admission: base.admission }),
        });
      }

      const layers: ScaffoldSetLayer[] = [...base.layers];
      const allConflicts: ScaffoldTemplateConflict[] = [];
      const extList = extensionsByTarget.get(setId) ?? [];

      // Group extending layers by origin rank ascending.
      for (const origin of ORIGINS) {
        const bucket = extList
          .filter((c) => c.origin === origin)
          .sort((a, b) => {
            if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : 1;
            const ao = a.owner ?? '';
            const bo = b.owner ?? '';
            return ao < bo ? -1 : ao > bo ? 1 : 0;
          });
        if (bucket.length === 0) continue;

        // First detect equal-rank collisions across enabled candidates in this bucket.
        const enabledBucket = bucket.filter((c) => choice(levels, c.sourceId) && !c.error);
        const claimantsByKey = new Map<string, Candidate[]>();
        for (const cand of enabledBucket) {
          for (const t of cand.templates) {
            const key = templateKey(t.kind, t.name);
            const list = claimantsByKey.get(key) ?? [];
            list.push(cand);
            claimantsByKey.set(key, list);
          }
        }
        const equalRankContested = new Set<string>();
        for (const [key, claimants] of claimantsByKey.entries()) {
          if (claimants.length > 1) {
            equalRankContested.add(key);
            const [kind, ...rest] = key.split(':');
            allConflicts.push({
              kind: kind as 'boilerplate' | 'feature',
              name: rest.join(':'),
              reason: 'duplicate_equal_rank',
              competing: claimants.map((c) => ({
                sourceId: c.sourceId,
                origin: c.origin,
                ...(c.owner === undefined ? {} : { owner: c.owner }),
              })),
            });
          }
        }

        // Apply each candidate in the bucket.
        for (const cand of bucket) {
          const layerEnabled = choice(levels, cand.sourceId);
          const layerHostEnabled = personal ? choice(levels.slice(0, 1), cand.sourceId) : undefined;
          const contributedKeys: string[] = [];
          const layerConflicts: ScaffoldTemplateConflict[] = [];
          let layerErrorCode: ScaffoldLayerErrorCode | undefined = cand.errorCode;
          let layerError: string | undefined = cand.error;
          let layerRecovery: string | undefined;

          if (layerEnabled && !cand.error) {
            // Lazily check admission once per stored overlay candidate if any template uses `replaces`.
            let admissionResult: Awaited<ReturnType<typeof checkAdmission>> | undefined;
            const ensureAdmission = async () => {
              if (!admissionResult) {
                admissionResult = await checkAdmission(authority, identity, cand, signal);
              }
              return admissionResult;
            };

            for (const t of cand.templates) {
              const key = templateKey(t.kind, t.name);
              if (equalRankContested.has(key)) {
                // Equal-rank conflict drops both equal-rank candidates and preserves any uncontested lower-rank winner.
                layerConflicts.push({
                  kind: t.kind,
                  name: t.name,
                  reason: 'duplicate_equal_rank',
                  competing: (claimantsByKey.get(key) ?? []).map((c) => ({
                    sourceId: c.sourceId,
                    origin: c.origin,
                    ...(c.owner === undefined ? {} : { owner: c.owner }),
                  })),
                });
                layerErrorCode ??= 'equal_rank_conflict';
                continue;
              }

              const current = activeTemplates.get(key);
              if (!current) {
                if (t.replaces) {
                  const conflict: ScaffoldTemplateConflict = {
                    kind: t.kind,
                    name: t.name,
                    reason: 'replaces_target_absent',
                    competing: [
                      {
                        sourceId: cand.sourceId,
                        origin: cand.origin,
                        ...(cand.owner === undefined ? {} : { owner: cand.owner }),
                      },
                    ],
                  };
                  layerConflicts.push(conflict);
                  allConflicts.push(conflict);
                  layerErrorCode ??= 'replaces_target_absent';
                  continue;
                }
                activeTemplates.set(key, { template: t, candidate: cand, admitted: false });
                contributedKeys.push(key);
                continue;
              }

              // Lower-rank template already exists at this key.
              if (cand.origin === 'plugin') {
                const conflict: ScaffoldTemplateConflict = {
                  kind: t.kind,
                  name: t.name,
                  reason: 'plugin_cannot_replace',
                  competing: [
                    {
                      sourceId: current.candidate.sourceId,
                      origin: current.candidate.origin,
                      ...(current.candidate.owner === undefined ? {} : { owner: current.candidate.owner }),
                    },
                    {
                      sourceId: cand.sourceId,
                      origin: cand.origin,
                      ...(cand.owner === undefined ? {} : { owner: cand.owner }),
                    },
                  ],
                };
                layerConflicts.push(conflict);
                allConflicts.push(conflict);
                continue;
              }

              // Stored overlay targeting an existing lower-rank template.
              if (!t.replaces) {
                const conflict: ScaffoldTemplateConflict = {
                  kind: t.kind,
                  name: t.name,
                  reason: 'unmarked_collision',
                  competing: [
                    {
                      sourceId: current.candidate.sourceId,
                      origin: current.candidate.origin,
                      ...(current.candidate.owner === undefined ? {} : { owner: current.candidate.owner }),
                    },
                    {
                      sourceId: cand.sourceId,
                      origin: cand.origin,
                    },
                  ],
                };
                layerConflicts.push(conflict);
                allConflicts.push(conflict);
                continue;
              }

              const adm = await ensureAdmission();
              if (adm.status !== 'admitted') {
                const conflict: ScaffoldTemplateConflict = {
                  kind: t.kind,
                  name: t.name,
                  reason: 'replaces_unadmitted',
                  competing: [
                    {
                      sourceId: current.candidate.sourceId,
                      origin: current.candidate.origin,
                      ...(current.candidate.owner === undefined ? {} : { owner: current.candidate.owner }),
                    },
                    {
                      sourceId: cand.sourceId,
                      origin: cand.origin,
                    },
                  ],
                };
                layerConflicts.push(conflict);
                allConflicts.push(conflict);
                layerErrorCode = adm.status === 'unavailable' ? 'admission_store_unavailable' : 'replaces_unadmitted';
                layerError =
                  adm.status === 'unavailable'
                    ? adm.error
                    : `Overlay "${cand.sourceId}" declares replaces without a valid admission record.`;
                if (adm.status === 'unadmitted') layerRecovery = ADMISSION_RECOVERY;
                continue;
              }

              const ownerMatches = t.replaces.owner === undefined ? true : t.replaces.owner === current.candidate.owner;
              const targetMatches =
                t.replaces.origin === current.candidate.origin &&
                t.replaces.sourceId === current.candidate.sourceId &&
                ownerMatches;
              if (!targetMatches) {
                const conflict: ScaffoldTemplateConflict = {
                  kind: t.kind,
                  name: t.name,
                  reason: 'replaces_target_mismatch',
                  competing: [
                    {
                      sourceId: current.candidate.sourceId,
                      origin: current.candidate.origin,
                      ...(current.candidate.owner === undefined ? {} : { owner: current.candidate.owner }),
                    },
                    {
                      sourceId: cand.sourceId,
                      origin: cand.origin,
                    },
                  ],
                };
                layerConflicts.push(conflict);
                allConflicts.push(conflict);
                continue;
              }

              activeTemplates.set(key, {
                template: t,
                candidate: cand,
                admitted: true,
                admission: adm.record,
              });
              contributedKeys.push(key);
            }
          }

          layers.push({
            sourceId: cand.sourceId,
            origin: cand.origin,
            ...(cand.owner === undefined ? {} : { owner: cand.owner }),
            ...(cand.path === undefined ? {} : { path: cand.path }),
            mode: 'extend',
            enabled: layerEnabled,
            ...(layerHostEnabled === undefined ? {} : { hostEnabled: layerHostEnabled }),
            templates: contributedKeys,
            ...(layerError === undefined ? {} : { error: layerError }),
            ...(layerErrorCode === undefined ? {} : { errorCode: layerErrorCode }),
            ...(layerRecovery === undefined ? {} : { recoveryAction: layerRecovery }),
            ...(layerConflicts.length === 0 ? {} : { conflicts: layerConflicts }),
          });
        }
      }

      const view: ScaffoldSetView = {
        id: setId,
        label: base.candidate.source.label,
        description: base.candidate.source.description,
        origin: base.candidate.origin,
        ...(base.candidate.owner === undefined ? {} : { owner: base.candidate.owner }),
        ...(base.candidate.path === undefined ? {} : { path: base.candidate.path }),
        enabled: choice(levels, setId),
        ...(personal ? { hostEnabled: choice(levels.slice(0, 1), setId) } : {}),
        ...(base.overrides === undefined ? {} : { overrides: base.overrides }),
        templates: [...activeTemplates.values()].map((entry) => entry.template),
        ...(base.candidate.files === undefined ? {} : { files: base.candidate.files }),
        ...(base.candidate.error === undefined ? {} : { error: base.candidate.error }),
        layers,
        ...(allConflicts.length === 0 ? {} : { conflicts: allConflicts }),
      };

      resolved.set(setId, {
        view,
        baseCandidate: base.candidate,
        templates: activeTemplates,
      });
    }

    // Append inert views for broken/orphaned extending sets (never overwriting a full set).
    for (const [id, inert] of inertViews.entries()) {
      if (!resolved.has(id)) resolved.set(id, inert);
    }

    return resolved;
  };

  const writeSettings = async (directory: string, settings: ScopeSettings): Promise<void> => {
    getOrThrow(await fs.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT));
    const content = `${JSON.stringify({ disabled: [...settings.disabled].sort(), enabled: [...settings.enabled].sort() }, null, 2)}\n`;
    getOrThrow(await fs.writeFile(path.join(directory, SCAFFOLD_SETTINGS_FILE), content, BACKGROUND_CONTEXT));
  };

  /** Locate one physical stored set at `scope`/`id`, supporting both flat folders and pointer-backed `_revs/`. */
  const locate = async (scope: ScaffoldSetScope, id: string, signal: AbortSignal) => {
    const { folders, identity, authority, levels, ordered } = await collect(signal);
    const directory = requireDirectory(folders, scope);
    const parsedId = Schema.decodeUnknownSync(scaffoldSetId)(id);
    const usesPointers = authority.readPointer !== undefined && authority.pointerScopes?.includes(scope) === true;

    let target = path.join(directory, parsedId);
    let existing: Record<string, string> | undefined;
    if (usesPointers && authority.readPointer) {
      const tenantKey = tenantKeyFor(scope, identity, configuredIdentity !== undefined);
      const pointer = await authority.readPointer({ tenantKey, scope, sourceId: parsedId }, signal);
      if (pointer && !pointer.deleted) {
        const revId = Schema.decodeUnknownSync(scaffoldRevIdSchema)(pointer.revId);
        target = path.join(directory, '_revs', parsedId, revId);
        existing = await readSet(target, signal);
      } else if (!pointer) {
        existing = await readSet(target, signal);
      }
    } else {
      existing = await readSet(target, signal);
    }

    const existingCandidate = ordered.find((c) => c.sourceId === parsedId && c.origin === scope);
    const others = ordered
      .filter((candidate) => candidate.sourceId === parsedId && candidate.origin !== scope)
      .map((candidate) => candidate.origin);
    return {
      folders,
      identity,
      authority,
      directory,
      target,
      existing,
      existingCandidate,
      existingExtends: existingCandidate?.extends,
      ordered,
      others,
      enabled: choice(levels, parsedId),
    };
  };

  const prepareSave = async (input: ScaffoldSetDraft, signal: AbortSignal): Promise<ScaffoldPreparedSave> => {
    const draft = Schema.decodeUnknownSync(scaffoldSetDraftSchema, { onExcessProperty: 'error' })(input);
    const files = new Map<string, string>();
    for (const [file, content] of Object.entries(draft.files)) files.set(safeRelative(file, 'Set file'), content);
    const config = parseScaffoldConfig(files.get('scaffold.yaml') ?? '', `Set ${draft.id}`);
    if (listScaffoldTemplates(config).length === 0)
      throw new Error('scaffold.yaml declares no boilerplate or feature.');
    const missing = scaffoldIncludeSources(config).filter((file) => !files.has(file) && !files.has(`${file}.liquid`));
    if (missing.length > 0)
      throw new Error(`scaffold.yaml includes files the set does not have: ${missing.join(', ')}.`);
    // Parse every executable Liquid field at prepareSave time (syntax + forbidden tags).
    validateScaffoldDraftLiquid(config, files);
    // Settings show the draft's label and description; the set keeps them in its own scaffold.yaml.
    const document = parseDocument(files.get('scaffold.yaml')!);
    document.set('label', draft.label);
    document.set('description', draft.description);
    files.set('scaffold.yaml', document.toString());

    const { target, existing, others, enabled } = await locate(draft.scope, draft.id, signal);
    const rank = ORIGINS.indexOf(draft.scope);
    const impact = {
      overrides: highest(others.filter((origin) => ORIGINS.indexOf(origin) < rank)),
      hiddenBy: highest(others.filter((origin) => ORIGINS.indexOf(origin) > rank)),
      enabled,
    };
    const before = existing ?? {};
    const paths = [...files.keys()].sort();
    const impactPayload = {
      scope: draft.scope,
      id: draft.id,
      extends: config.extends ?? null,
      overrides: impact.overrides,
      hiddenBy: impact.hiddenBy,
      enabled: impact.enabled,
      registryGeneration: registryGeneration?.() ?? 0,
    };
    const impactDigest = await digestOfScaffoldFiles({ impact: JSON.stringify(impactPayload) });
    return {
      draft: { ...draft, files: Object.fromEntries(files) },
      baseline: {
        target,
        digest: existing ? await digestOfScaffoldFiles(existing) : 'absent',
        impact: impactDigest,
      },
      replaces: existing !== undefined,
      added: paths.filter((file) => !(file in before)),
      changed: paths.filter((file) => file in before && before[file] !== files.get(file)),
      removed: Object.keys(before).filter((file) => !files.has(file)),
      impact,
    };
  };

  const prepareRemove = async ({ scope, id }: ScaffoldSetRef, signal: AbortSignal): Promise<ScaffoldPreparedRemove> => {
    const { target, existing, existingCandidate, existingExtends, ordered, others, enabled } = await locate(
      scope,
      id,
      signal,
    );
    if (!existing) throw new Error(`There is no ${scope} template set "${id}".`);
    // Above this scope the set was never active; below, the highest remaining origin takes over.
    const activeAfter = highest(others);
    // `enabled` folds only the levels this library sees, so a host page never speaks for a repository's choice.
    const outcome = activeAfter === null ? 'none' : enabled ? 'active' : 'off';
    const targetSetId = existingExtends ?? id;
    const remainingCandidates = ordered.filter(
      (candidate) =>
        !(candidate.origin === scope && candidate.sourceId === id) &&
        ((candidate.extends === undefined && candidate.sourceId === targetSetId) || candidate.extends === targetSetId),
    );
    const templateOutcomes: ScaffoldTemplateRemovalOutcome[] = (existingCandidate?.templates ?? []).map((tpl) => {
      const keyOrigins = remainingCandidates
        .filter((candidate) => candidate.templates.some((t) => t.kind === tpl.kind && t.name === tpl.name))
        .map((candidate) => candidate.origin);
      const keyActiveAfter = highest(keyOrigins);
      return {
        kind: tpl.kind,
        name: tpl.name,
        activeAfter: keyActiveAfter,
        outcome: keyActiveAfter === null ? 'none' : enabled ? 'active' : 'off',
      };
    });
    const impactDigest = await digestOfScaffoldFiles({
      impact: JSON.stringify({
        scope,
        id,
        activeAfter,
        outcome,
        templateOutcomes,
        registryGeneration: registryGeneration?.() ?? 0,
      }),
    });
    return {
      baseline: { target, digest: await digestOfScaffoldFiles(existing), impact: impactDigest },
      files: Object.keys(existing),
      activeAfter,
      outcome,
      templateOutcomes,
    };
  };

  const assertUnchanged = (id: string, expected: ScaffoldSetBaseline, current: ScaffoldSetBaseline): void => {
    if (!sameBaseline(expected, current))
      throw new ScaffoldSetChangedError({
        message: `Template set "${id}" changed since approval; nothing was written.`,
      });
  };

  const backupPathFor = (directory: string, sourceId: string): string =>
    path.join(directory, `.po-scaffold-backup-${sourceId}`);

  /** Exclusive-lease-only crash recovery for local flat folders. Never called by readers. */
  const recoverBackupUnderLease = async (directory: string, sourceId: string): Promise<void> => {
    const target = path.join(directory, sourceId);
    const backup = backupPathFor(directory, sourceId);
    if (!(await exists(fs, target)) && (await exists(fs, backup))) {
      getOrThrow(await fs.renameFile(backup, target, BACKGROUND_CONTEXT));
    }
  };

  const commitFlatSave = async (draft: ScaffoldSetDraft, directory: string, signal: AbortSignal): Promise<void> => {
    const target = path.join(directory, draft.id);
    const staging = path.join(directory, `.${draft.id}.staging-${crypto.randomUUID()}`);
    const backup = backupPathFor(directory, draft.id);
    try {
      for (const [file, content] of Object.entries(draft.files)) {
        signal.throwIfAborted();
        getOrThrow(await fs.createDir(path.dirname(path.join(staging, file)), { recursive: true }, BACKGROUND_CONTEXT));
        getOrThrow(await fs.writeFile(path.join(staging, file), content, BACKGROUND_CONTEXT));
      }
      signal.throwIfAborted();
      if (await exists(fs, target)) {
        await fs.remove(backup, { recursive: true, force: true }, BACKGROUND_CONTEXT);
        getOrThrow(await fs.renameFile(target, backup, BACKGROUND_CONTEXT));
        const swapped = await fs.renameFile(staging, target, BACKGROUND_CONTEXT);
        if (!swapped.ok) {
          getOrThrow(await fs.renameFile(backup, target, BACKGROUND_CONTEXT));
          throw new Error(`Failed to swap template set "${draft.id}": ${swapped.error.message}`, {
            cause: swapped.error,
          });
        }
        await fs.remove(backup, { recursive: true, force: true }, BACKGROUND_CONTEXT);
      } else {
        getOrThrow(await fs.renameFile(staging, target, BACKGROUND_CONTEXT));
      }
    } catch (error) {
      await fs.remove(staging, { recursive: true, force: true }, BACKGROUND_CONTEXT);
      throw error instanceof Error ? error : new Error('Template set save failed.', { cause: error });
    }
  };

  const commitPointerSave = async (
    draft: ScaffoldSetDraft,
    directory: string,
    revId: string,
    signal: AbortSignal,
  ): Promise<void> => {
    const staging = path.join(directory, '_staging', draft.id, revId);
    const revDir = path.join(directory, '_revs', draft.id, revId);
    try {
      for (const [file, content] of Object.entries(draft.files)) {
        signal.throwIfAborted();
        getOrThrow(await fs.createDir(path.dirname(path.join(staging, file)), { recursive: true }, BACKGROUND_CONTEXT));
        getOrThrow(await fs.writeFile(path.join(staging, file), content, BACKGROUND_CONTEXT));
      }
      signal.throwIfAborted();
      for (const [file, content] of Object.entries(draft.files)) {
        signal.throwIfAborted();
        getOrThrow(await fs.createDir(path.dirname(path.join(revDir, file)), { recursive: true }, BACKGROUND_CONTEXT));
        getOrThrow(await fs.writeFile(path.join(revDir, file), content, BACKGROUND_CONTEXT));
      }
    } finally {
      const removed = await fs.remove(staging, { recursive: true, force: true }, BACKGROUND_CONTEXT);
      if (!removed.ok && removed.error.code !== 'not_found') {
        warn(`po-scaffold: staging cleanup failed for "${draft.id}": ${removed.error.message}`);
      }
    }
  };

  const withLease = async <T>(
    authority: ScaffoldAuthority,
    domainKey: string,
    keys: readonly string[],
    signal: AbortSignal,
    fn: (lease: { leaseToken: string; generation: number; updateGeneration: (g: number) => void }) => Promise<T>,
  ): Promise<T> => {
    const lease = await authority.acquireLease({ domainKey, keys, staleMs: staleLockMs }, signal);
    let currentGeneration = lease.generation;
    try {
      return await fn({
        leaseToken: lease.leaseToken,
        generation: currentGeneration,
        updateGeneration: (g) => {
          currentGeneration = g;
        },
      });
    } finally {
      try {
        await authority.releaseLease(
          { domainKey, keys, leaseToken: lease.leaseToken, expectedGeneration: currentGeneration },
          signal,
        );
      } catch (releaseError) {
        warn(`po-scaffold: lease release failed: ${message(releaseError)}`);
      }
    }
  };

  return {
    prepareSave,
    prepareRemove,

    async list(signal) {
      return [...(await resolve(signal)).values()].map(({ view }) => view);
    },

    async open(id, signal) {
      const found = (await resolve(signal)).get(id);
      if (!found) throw new Error(`Unknown template set "${id}".`);
      if (found.view.error) throw new Error(found.view.error);
      if (!found.view.enabled) throw new Error(`Template set "${id}" is turned off in Settings.`);
      return { view: found.view, source: found.baseCandidate.source };
    },

    async openTemplate({ set, kind, name }, signal) {
      const found = (await resolve(signal)).get(set);
      if (!found) throw new Error(`scaffold_set_unknown: Unknown template set "${set}".`);
      if (found.view.error) throw new Error(`scaffold_set_unreadable: ${found.view.error}`);
      if (!found.view.enabled) throw new Error(`scaffold_set_off: Template set "${set}" is turned off in Settings.`);

      const key = templateKey(kind, name);
      const entry = found.templates.get(key);
      if (!entry) {
        const conflict = found.view.conflicts?.find((c) => c.kind === kind && c.name === name);
        if (conflict) {
          throw new Error(
            `scaffold_template_conflict: Template "${name}" in set "${set}" has a conflict (${conflict.reason}).`,
          );
        }
        throw new Error(`scaffold_template_unknown: Unknown ${kind} "${name}" in template set "${set}".`);
      }

      const { candidate, template, admitted, admission } = entry;
      if (isStoredOrigin(candidate.origin) && candidate.root) {
        const files = await readSetWithRetry(candidate.root, signal);
        if (admitted && admission) {
          const digest = await digestOfScaffoldFiles(files);
          if (digest !== admission.contentDigest) {
            throw new ScaffoldSetChangedError({
              message: `scaffold_changed_since_approval: Stored template set "${candidate.sourceId}" changed after admission.`,
            });
          }
        }
        const map = new Map(Object.entries(files));
        return {
          view: found.view,
          template,
          source: snapshotSource(candidate.sourceId, candidate.source.label, candidate.source.description, map),
        };
      }

      return { view: found.view, template, source: candidate.source };
    },

    async readTemplateDraft({ set, template: templateName, kind }, signal) {
      const found = (await resolve(signal)).get(set);
      if (!found) throw new Error(`scaffold_set_unknown: Unknown template set "${set}".`);
      if (found.view.error) throw new Error(`scaffold_set_unreadable: ${found.view.error}`);

      const matches = [...found.templates.values()].filter(
        (entry) => entry.template.name === templateName && (kind === undefined || entry.template.kind === kind),
      );
      if (matches.length === 0) {
        throw new Error(`scaffold_template_unknown: Template "${templateName}" was not found in set "${set}".`);
      }
      if (matches.length > 1) {
        throw new Error(
          `scaffold_ambiguous_template: Template "${templateName}" matches both a boilerplate and a feature in "${set}"; specify kind.`,
        );
      }

      const winner = matches[0]!;
      const winnerKind = winner.template.kind;
      const yamlRaw = await winner.candidate.source.readTemplate('scaffold.yaml');
      const yamlText = scaffoldYamlText(yamlRaw, winner.candidate.source.label);
      const parsedConfig = parseScaffoldConfig(yamlText, winner.candidate.source.label);
      const defList = winnerKind === 'boilerplate' ? parsedConfig.boilerplate : parsedConfig.features;
      const definition = defList.find((d) => d.name === templateName);
      if (!definition) {
        throw new Error(
          `scaffold_template_unknown: Template "${templateName}" could not be read from "${winner.candidate.sourceId}".`,
        );
      }

      const replaces = {
        origin: winner.candidate.origin,
        sourceId: winner.candidate.sourceId,
        ...(winner.candidate.owner === undefined ? {} : { owner: winner.candidate.owner }),
      } satisfies ScaffoldTemplateReplacesRef;

      const singleConfig = {
        label: `${found.view.label} (${templateName})`,
        description: definition.description || `Custom ${templateName} overlay for ${set}.`,
        extends: set,
        boilerplate: winnerKind === 'boilerplate' ? [{ ...definition, replaces }] : [],
        features: winnerKind === 'feature' ? [{ ...definition, replaces }] : [],
      };

      const includeSources = scaffoldIncludeSources(singleConfig);
      const files: Record<string, string> = {};
      for (const rel of includeSources) {
        signal.throwIfAborted();
        const liquidKey = `${rel}.liquid`;
        let content = await winner.candidate.source.readTemplate(liquidKey);
        let fileKey = liquidKey;
        if (content === '') {
          content = await winner.candidate.source.readTemplate(rel);
          fileKey = rel;
        }
        if (typeof content !== 'string' || content.includes('\0')) {
          throw new Error(
            `scaffold_binary_unsupported: Template "${templateName}" contains binary content in "${fileKey}" and cannot be extracted as a text draft.`,
          );
        }
        files[fileKey] = content;
      }

      const yamlObj: Record<string, unknown> = {
        label: singleConfig.label,
        description: singleConfig.description,
        extends: set,
        ...(winnerKind === 'boilerplate'
          ? { boilerplate: [{ ...definition, replaces }] }
          : { features: [{ ...definition, replaces }] }),
      };
      files['scaffold.yaml'] = stringify(yamlObj);

      const suggestedId = `${set}-${templateName}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, '-')
        .replace(/^-+|-+$/gu, '')
        .slice(0, 64);

      const draft: ScaffoldSetDraft = {
        scope: workspaceRoot ? 'workspace' : 'host',
        id: Schema.is(scaffoldSetId)(suggestedId) ? suggestedId : 'custom-overlay',
        label: singleConfig.label.slice(0, 80),
        description: singleConfig.description.slice(0, 400),
        files,
      };

      return { set, kind: winnerKind, template: templateName, replaces, draft };
    },

    async save({ baseline, ...input }, signal): Promise<ScaffoldSetSaveResult> {
      const startGen = registryGeneration?.();
      const first = await prepareSave(input, signal);
      const { draft } = first;
      const newConfig = parseScaffoldConfig(draft.files['scaffold.yaml'] ?? '', `Set ${draft.id}`);
      const targetSetId = newConfig.extends ?? draft.id;

      const located = await locate(draft.scope, draft.id, signal);
      const { authority, identity, directory, existingExtends } = located;
      const domainKey = domainKeyFor(identity, draft.scope);
      const tenantKey = tenantKeyFor(draft.scope, identity, configuredIdentity !== undefined);
      const leaseKeys = [
        `source:${draft.scope}:${draft.id}`,
        `target:${targetSetId}`,
        ...(existingExtends && existingExtends !== targetSetId ? [`target:${existingExtends}`] : []),
      ];

      await withLease(authority, domainKey, leaseKeys, signal, async (lease) => {
        const usesPointers = authority.pointerScopes?.includes(draft.scope) === true;
        if (!usesPointers) {
          await recoverBackupUnderLease(directory, draft.id);
        }
        if (startGen !== undefined && registryGeneration?.() !== startGen) {
          throw new ScaffoldSetChangedError({
            message: `Template set "${draft.id}" changed due to plugin registration change.`,
          });
        }
        const rechecked = await prepareSave(input, signal);
        assertUnchanged(draft.id, baseline ?? first.baseline, rechecked.baseline);

        const contentDigest = await digestOfScaffoldFiles(draft.files as Record<string, string>);
        let revId: string | undefined;
        if (usesPointers) {
          revId = crypto.randomUUID().replace(/-/gu, '').slice(0, 24);
          await commitPointerSave(draft, directory, revId, signal);
        } else {
          await commitFlatSave(draft, directory, signal);
        }

        const committed = await authority.commitMutation(
          {
            domainKey,
            keys: leaseKeys,
            tenantKey,
            scope: draft.scope,
            sourceId: draft.id,
            leaseToken: lease.leaseToken,
            expectedGeneration: lease.generation,
            op: {
              kind: 'publish',
              ...(revId === undefined ? {} : { revId }),
              contentDigest,
              admit: true,
            },
          },
          signal,
        );
        lease.updateGeneration(committed.generation);
      });

      const resolvedMap = await resolve(signal);
      const saved = resolvedMap.get(targetSetId)?.view ?? resolvedMap.get(draft.id)?.view;
      if (!saved) throw new Error(`Template set "${draft.id}" was saved but could not be read back.`);
      return { view: saved, sourceId: draft.id, targetSetId };
    },

    async readFiles({ scope, id }, signal) {
      const { existing } = await locate(scope, id, signal);
      if (!existing) throw new Error(`There is no ${scope} template set "${id}".`);
      return existing;
    },

    async remove({ baseline, ...ref }, signal) {
      const first = await prepareRemove(ref, signal);
      const located = await locate(ref.scope, ref.id, signal);
      const { authority, identity, directory, existingExtends } = located;
      const domainKey = domainKeyFor(identity, ref.scope);
      const tenantKey = tenantKeyFor(ref.scope, identity, configuredIdentity !== undefined);
      const targetSetId = existingExtends ?? ref.id;
      const leaseKeys = [`source:${ref.scope}:${ref.id}`, `target:${targetSetId}`];

      await withLease(authority, domainKey, leaseKeys, signal, async (lease) => {
        const usesPointers = authority.pointerScopes?.includes(ref.scope) === true;
        if (!usesPointers) {
          await recoverBackupUnderLease(directory, ref.id);
        }
        assertUnchanged(ref.id, baseline ?? first.baseline, (await prepareRemove(ref, signal)).baseline);

        if (!usesPointers) {
          getOrThrow(await fs.remove(first.baseline.target, { recursive: true }, BACKGROUND_CONTEXT));
        }
        const committed = await authority.commitMutation(
          {
            domainKey,
            keys: leaseKeys,
            tenantKey,
            scope: ref.scope,
            sourceId: ref.id,
            leaseToken: lease.leaseToken,
            expectedGeneration: lease.generation,
            op: { kind: 'remove' },
          },
          signal,
        );
        lease.updateGeneration(committed.generation);
      });
    },

    async scopes(signal) {
      const folders = await directories(signal);
      return SCOPES.filter((scope) => directoryOf(folders, scope) !== undefined);
    },

    async setEnabled({ scope, id, enabled }, signal) {
      Schema.decodeUnknownSync(scaffoldSetId)(id);
      const folders = await directories(signal);
      const identity = await resolveIdentity(signal);
      const authority = await getAuthority(folders);
      const directory = requireDirectory(folders, scope);
      const domainKey = domainKeyFor(identity, scope);
      const tenantKey = tenantKeyFor(scope, identity, configuredIdentity !== undefined);
      const leaseKeys = [`settings:${scope}`, `source:${scope}:${id}`, `target:${id}`];

      await withLease(authority, domainKey, leaseKeys, signal, async (lease) => {
        signal.throwIfAborted();
        if (!authority.readSettings) {
          const levels = await allSettings(authority, folders, identity, signal);
          const at = SCOPES.indexOf(scope);
          const settings = levels[at]!;
          settings.disabled.delete(id);
          settings.enabled.delete(id);
          if (!enabled) settings.disabled.add(id);
          // A level records "on" only to override a level below that turned the set off.
          else if (!choice(levels.slice(0, at), id)) settings.enabled.add(id);
          await writeSettings(directory, settings);
        }
        const committed = await authority.commitMutation(
          {
            domainKey,
            keys: leaseKeys,
            tenantKey,
            scope,
            sourceId: id,
            leaseToken: lease.leaseToken,
            expectedGeneration: lease.generation,
            op: { kind: 'setEnabled', id, enabled },
          },
          signal,
        );
        lease.updateGeneration(committed.generation);
      });
    },
  };
}
