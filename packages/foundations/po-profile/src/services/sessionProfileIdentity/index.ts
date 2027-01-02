import {
  type AgentProfile,
  inlineProfile,
  inspectPersonaFrontMatter,
  inspectPersonaIconAsync,
  inspectProfilePresenceAsync,
  loadProfileManagementCatalogAsync,
  type ProfileManagementCatalog,
  readPersonaFilesAsync,
} from '@agimon-ai/po-config/profiles';
import type { PoAppliedProfileIdentity } from '@agimon-ai/po-core/hubChannel';
import { isProvenOwnerIdentity, profileOwnerKey } from '@agimon-ai/po-core/profileIdentity';
import type {
  SessionProfileIdentityOutcome,
  SessionProfileIdentityResolutionInput,
} from '@agimon-ai/po-core/profileIdentity';
import type { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect, References } from 'effect';
import type { Path } from 'effect';

import { FILE_PROFILE_SOURCE_ID } from '../launchProfiles/type';
import { PROFILE_SOURCES_CONTRACT, profileRegistry } from '../profileSources';
import type { ProfileScope, ProfileSources } from '../profileSources/type';
import { profileBindingKey, profileCatalogDigest } from './ownerKeys';
import type {
  CandidateOwnerResult,
  OwnerProfileIdentityResult,
  ProfileIoContext,
  ResolveOwnerProfileIdentityInput,
  SessionProfileIdentityResolverOptions,
} from './type';

const CATALOG_CACHE_PREFIX = 'po-profile:managed-catalog:';

function catalogCacheKey(
  configRoot: string,
  configHomeDirectory?: string,
  configEnvironment?: Readonly<{ readonly PO_HOME?: string }>,
): string {
  return `${CATALOG_CACHE_PREFIX}${JSON.stringify([configRoot, configHomeDirectory ?? '', configEnvironment?.PO_HOME ?? ''])}`;
}

async function loadManagedCatalogCached(
  path: Path.Path,
  fs: ResolveOwnerProfileIdentityInput['fs'],
  context: ProfileIoContext,
  configRoot: string,
  configHomeDirectory: string,
  configEnvironment: Readonly<{ readonly PO_HOME?: string }> | undefined,
  passCache: Map<string, unknown> | undefined,
): Promise<ProfileManagementCatalog> {
  const key = catalogCacheKey(configRoot, configHomeDirectory, configEnvironment);
  if (passCache?.has(key)) {
    return (await passCache.get(key)) as ProfileManagementCatalog;
  }
  const pending = loadProfileManagementCatalogAsync(
    fs,
    configRoot,
    context,
    configHomeDirectory,
    configEnvironment,
    path,
  );
  passCache?.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    passCache?.delete(key);
    throw error instanceof Error ? error : new Error('Profile management catalog failed to load', { cause: error });
  }
}

function parseOwnerReference(bindingKey: string | null | undefined): string | undefined {
  if (typeof bindingKey !== 'string' || bindingKey === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(bindingKey);
    if (Array.isArray(parsed) && parsed.length === 4 && typeof parsed[3] === 'string' && parsed[3] !== '') {
      return parsed[3];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function buildFileOwnerIdentity(
  path: Path.Path,
  profile: AgentProfile,
  layer: 'personal' | 'repository',
  declaringFile: string,
  configRoot: string,
): Promise<PoAppliedProfileIdentity> {
  const bindingKey = profileBindingKey(profile.integration) ?? null;
  if (layer === 'repository') {
    return {
      name: profile.name,
      origin: 'repository',
      sourceId: FILE_PROFILE_SOURCE_ID,
      sourceRoot: path.resolve(configRoot),
      bindingKey,
    };
  }
  return {
    name: profile.name,
    origin: 'personal',
    sourceId: FILE_PROFILE_SOURCE_ID,
    catalogDigest: await profileCatalogDigest(path.resolve(declaringFile)),
    bindingKey,
  };
}

/**
 * Resolves the single winning profile for `name` (file profiles before contributed sources)
 * and builds its proven ownership identity when provenance is available.
 * If a file profile matches but `managed` lacks its entry, returns `{ profile, owner: undefined }`
 * without falling through to contributed sources.
 */
export async function candidateOwnerIdentity(
  path: Path.Path,
  files: readonly AgentProfile[],
  managed: ProfileManagementCatalog | undefined,
  sources: ProfileSources | undefined,
  scope: ProfileScope | undefined,
  configRoot: string,
  name: string,
): Promise<CandidateOwnerResult | undefined> {
  const fileMatch = files.find((candidate) => candidate.name === name);
  if (fileMatch !== undefined) {
    const managedEntry = managed?.profiles.find((entry) => entry.profile.name === name);
    if (managedEntry === undefined) return { profile: fileMatch, owner: undefined };
    const owner = await buildFileOwnerIdentity(
      path,
      fileMatch,
      managedEntry.origin.layer,
      managedEntry.origin.declaringFile,
      configRoot,
    );
    return { profile: fileMatch, owner };
  }

  const sourcedMatch = sources?.listSourced(scope).find((entry) => entry.profile.name === name);
  if (sourcedMatch === undefined) return undefined;
  return {
    profile: sourcedMatch.profile,
    owner: {
      name: sourcedMatch.profile.name,
      origin: 'plugin',
      sourceId: sourcedMatch.sourceId,
      bindingKey: profileBindingKey(sourcedMatch.profile.integration) ?? null,
    },
  };
}

/**
 * Verifies a proven profile owner and resolves its authoritative display name and icon.
 * Distinguishes confirmed resolution (`resolved`), transient/unready/malformed state
 * (`indeterminate`), and confirmed withdrawal or takeover (`withdrawn`).
 */
export async function resolveOwnerProfileIdentity(
  input: ResolveOwnerProfileIdentityInput,
): Promise<OwnerProfileIdentityResult> {
  const {
    fs,
    context,
    configRoot,
    configHomeDirectory,
    configEnvironment,
    sources,
    scope,
    activeProfile,
    owner,
    passCache,
  } = input;
  const { path } = input;

  if (!isProvenOwnerIdentity(owner) || owner.name !== activeProfile) {
    return { kind: 'indeterminate' };
  }

  const expectedOwnerKey = profileOwnerKey(owner);

  if (owner.origin === 'plugin') {
    const source = sources?.source(owner.sourceId);
    if (source === undefined) return { kind: 'indeterminate' };
    try {
      if (source.isScopeReady?.(scope) === false) return { kind: 'indeterminate' };
    } catch {
      return { kind: 'indeterminate' };
    }

    let rawCandidates;
    try {
      rawCandidates = source.list(scope);
    } catch {
      return { kind: 'indeterminate' };
    }

    const matchingName = rawCandidates.filter((candidate) => candidate.name === activeProfile);
    let hasInvalidCandidate = false;
    const matchedOwners: Array<{
      readonly profile: AgentProfile;
      readonly rawProfileMd: string | undefined;
    }> = [];

    for (const candidate of matchingName) {
      let parsed: AgentProfile;
      try {
        parsed = inlineProfile(candidate);
      } catch {
        hasInvalidCandidate = true;
        continue;
      }
      const candidateBindingKey = profileBindingKey(parsed.integration) ?? null;
      if (candidateBindingKey === (owner.bindingKey ?? null)) {
        matchedOwners.push({ profile: parsed, rawProfileMd: candidate.files['profile.md'] });
      }
    }

    const ownerReference = parseOwnerReference(owner.bindingKey);
    if (matchedOwners.length === 1) {
      const winner = matchedOwners[0]!;
      if (winner.rawProfileMd !== undefined) {
        const frontMatter = inspectPersonaFrontMatter(winner.rawProfileMd);
        if (frontMatter.status === 'malformed') return { kind: 'indeterminate' };
      }
      return {
        kind: 'resolved',
        owner,
        identity: {
          ...(winner.profile.identity?.name === undefined ? {} : { name: winner.profile.identity.name }),
          ...(winner.profile.identity?.icon === undefined ? {} : { icon: winner.profile.identity.icon }),
          ownerKey: expectedOwnerKey,
        },
      };
    }

    if (matchedOwners.length > 1 || hasInvalidCandidate) {
      return { kind: 'indeterminate' };
    }

    try {
      if (source.hasLoadFailure?.(scope, ownerReference) === true) return { kind: 'indeterminate' };
    } catch {
      return { kind: 'indeterminate' };
    }
    return { kind: 'withdrawn' };
  }

  if (configHomeDirectory === undefined) return { kind: 'indeterminate' };
  let managed: ProfileManagementCatalog;
  try {
    managed = await loadManagedCatalogCached(
      path,
      fs,
      context,
      configRoot,
      configHomeDirectory,
      configEnvironment,
      passCache,
    );
  } catch {
    return { kind: 'indeterminate' };
  }

  const entry = managed.profiles.find((candidate) => candidate.profile.name === activeProfile);
  if (entry === undefined) {
    if (managed.diagnostics?.some((diagnostic) => diagnostic.profile === activeProfile)) {
      return { kind: 'indeterminate' };
    }
    const presence = await inspectProfilePresenceAsync(
      fs,
      configRoot,
      activeProfile,
      context,
      configHomeDirectory,
      configEnvironment,
      owner.origin,
      path,
    );
    return presence === 'absent' ? { kind: 'withdrawn' } : { kind: 'indeterminate' };
  }

  const winnerOwner = await buildFileOwnerIdentity(
    path,
    entry.profile,
    entry.origin.layer,
    entry.origin.declaringFile,
    configRoot,
  );
  if (profileOwnerKey(winnerOwner) !== expectedOwnerKey) {
    return { kind: 'withdrawn' };
  }

  let personaFiles;
  try {
    personaFiles = await readPersonaFilesAsync(
      fs,
      entry.profile.personaRoot,
      entry.profile.persona,
      context,
      path,
      entry.profile.instructions,
    );
  } catch {
    return { kind: 'indeterminate' };
  }

  const profileMd = personaFiles.find((file) => file.file === 'profile.md');
  let displayName = entry.profile.identity?.name;
  let icon = entry.profile.identity?.icon;

  if (profileMd !== undefined) {
    const frontMatter = inspectPersonaFrontMatter(profileMd.raw);
    if (frontMatter.status === 'malformed') return { kind: 'indeterminate' };
    if (frontMatter.status === 'valid') {
      displayName = frontMatter.frontMatter.name;
      if (frontMatter.frontMatter.icon !== undefined) {
        const personaPath = path.join(entry.profile.personaRoot, entry.profile.persona);
        const iconCheck = await inspectPersonaIconAsync(fs, personaPath, frontMatter.frontMatter.icon, context, path);
        if (iconCheck.status === 'error') return { kind: 'indeterminate' };
        icon = iconCheck.status === 'ok' ? iconCheck.dataUrl : undefined;
      } else {
        icon = undefined;
      }
    } else {
      displayName = undefined;
      icon = undefined;
    }
  }

  return {
    kind: 'resolved',
    owner: winnerOwner,
    identity: {
      ...(displayName === undefined ? {} : { name: displayName }),
      ...(icon === undefined ? {} : { icon }),
      ownerKey: expectedOwnerKey,
    },
  };
}

/**
 * Builds a `HeadlessHubOptions['resolveSessionProfileIdentity']` resolver that verifies proven owners,
 * resolves provisional selections, and deduplicates background `sources.ready` warmups.
 */
export function createSessionProfileIdentityResolver(
  options: SessionProfileIdentityResolverOptions,
): (input: SessionProfileIdentityResolutionInput) => Promise<SessionProfileIdentityOutcome> {
  const { path, fs, context, sourcesForScope, onSourceReady } = options;
  const runLog = options.runLog ?? Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'));
  const inflightReady = new Map<string, { registry: ProfileSources; controller: AbortController }>();

  const triggerReady = (scope: ProfileScope | undefined): void => {
    const sources = sourcesForScope(scope);
    if (!sources) return;
    const key = scope?.workspaceId ?? '';
    if (inflightReady.has(key)) return;
    let ready = true;
    try {
      ready = sources.isScopeReady?.(scope) !== false;
    } catch {
      ready = false;
    }
    if (ready) return;
    const controller = new AbortController();
    const wait = { registry: profileRegistry(sources), controller };
    inflightReady.set(key, wait);
    void Promise.resolve()
      .then(() => sources.ready(scope, controller.signal))
      .then(
        () => {
          if (!controller.signal.aborted) onSourceReady?.();
        },
        (error) => {
          if (controller.signal.aborted) return;
          runLog(
            Effect.logWarning('[po-profile] Background profile source readiness wait failed.', {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        },
      )
      .finally(() => {
        if (inflightReady.get(key) === wait) inflightReady.delete(key);
      });
  };

  return async (input: SessionProfileIdentityResolutionInput): Promise<SessionProfileIdentityOutcome> => {
    const configRoot = input.session.configRoot ?? input.root;
    const configHomeDirectory = input.session.configHomeDirectory;
    const configEnvironment = input.session.configEnvironment;
    const scope: ProfileScope | undefined =
      input.session.workspaceId === undefined ? undefined : { workspaceId: input.session.workspaceId };
    const sources = sourcesForScope(scope);
    const key = scope?.workspaceId ?? '';
    const previous = inflightReady.get(key);
    if (previous && (!sources || previous.registry !== profileRegistry(sources))) {
      inflightReady.delete(key);
      previous.controller.abort();
    }

    if (input.appliedProfile !== undefined && input.appliedProfile.name === input.profile) {
      if (!isProvenOwnerIdentity(input.appliedProfile)) {
        triggerReady(scope);
        return { kind: 'indeterminate' };
      }
      const outcome = await resolveOwnerProfileIdentity({
        path,
        fs,
        context,
        configRoot,
        configHomeDirectory,
        configEnvironment,
        sources,
        scope,
        activeProfile: input.profile,
        owner: input.appliedProfile,
        passCache: input.passCache,
      });
      if (outcome.kind === 'resolved') {
        return {
          kind: 'resolved',
          identity: {
            ...(outcome.identity.name === undefined ? {} : { displayName: outcome.identity.name }),
            ...(outcome.identity.icon === undefined ? {} : { icon: outcome.identity.icon }),
            ownerKey: outcome.identity.ownerKey,
          },
        };
      }
      if (outcome.kind === 'indeterminate') triggerReady(scope);
      return outcome;
    }

    if (configHomeDirectory === undefined) {
      triggerReady(scope);
      return { kind: 'indeterminate' };
    }
    let managed: ProfileManagementCatalog | undefined;
    try {
      managed = await loadManagedCatalogCached(
        path,
        fs,
        context,
        configRoot,
        configHomeDirectory,
        configEnvironment,
        input.passCache,
      );
    } catch {
      triggerReady(scope);
      return { kind: 'indeterminate' };
    }

    const files = managed.profiles.map((entry) => entry.profile);
    const candidate = await candidateOwnerIdentity(path, files, managed, sources, scope, configRoot, input.profile);
    if (candidate !== undefined) {
      return {
        kind: 'resolved',
        identity: {
          ...(candidate.profile.identity?.name === undefined ? {} : { displayName: candidate.profile.identity.name }),
          ...(candidate.profile.identity?.icon === undefined ? {} : { icon: candidate.profile.identity.icon }),
          ...(candidate.owner === undefined ? {} : { ownerKey: profileOwnerKey(candidate.owner) }),
        },
      };
    }

    let sourcesReady = true;
    try {
      sourcesReady = sources?.isScopeReady?.(scope) !== false;
    } catch {
      sourcesReady = false;
    }
    if (!sourcesReady) {
      triggerReady(scope);
      return { kind: 'indeterminate' };
    }

    let loadFailed = false;
    try {
      loadFailed = sources?.hasLoadFailure?.(scope) === true;
    } catch {
      loadFailed = true;
    }
    if (loadFailed || managed.diagnostics?.some((diagnostic) => diagnostic.profile === input.profile)) {
      return { kind: 'indeterminate' };
    }
    return { kind: 'withdrawn' };
  };
}

/** The part of a server scope the refresh binding reads. */
export type ProfileSourcesScope = Pick<PoServerScope, 'follow'>;

interface RefCountedSubscription {
  count: number;
  readonly stop: () => void;
}

/**
 * Follows `PROFILE_SOURCES_CONTRACT` across one or more server scopes (host and workspace parent scopes),
 * deduplicating subscriptions per `ProfileSources` registry instance via ref counting and coalescing
 * change bursts with a cancellable microtask.
 */
export function bindProfileSourcesRefresh(
  roots: readonly ProfileSourcesScope[],
  onRefresh: () => void,
  runLog: (effect: Effect.Effect<void>) => void = Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info')),
): { readonly addRoot: (root: ProfileSourcesScope) => () => void; readonly dispose: () => void } {
  let disposed = false;
  let scheduled = false;
  let scheduleGeneration = 0;
  const subscriptions = new Map<ProfileSources, RefCountedSubscription>();
  const rootCleanups = new Set<() => void>();

  const scheduleRefresh = (): void => {
    if (disposed || scheduled) return;
    scheduled = true;
    const generation = scheduleGeneration;
    queueMicrotask(() => {
      if (disposed || generation !== scheduleGeneration) return;
      scheduled = false;
      onRefresh();
    });
  };

  const acquire = (sources: ProfileSources): (() => void) => {
    const existing = subscriptions.get(sources);
    if (existing !== undefined) {
      existing.count += 1;
    } else {
      const stop = sources.onChange?.(() => scheduleRefresh()) ?? (() => undefined);
      subscriptions.set(sources, { count: 1, stop });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const entry = subscriptions.get(sources);
      if (entry === undefined) return;
      entry.count -= 1;
      if (entry.count <= 0) {
        subscriptions.delete(sources);
        try {
          entry.stop();
        } catch (error) {
          runLog(
            Effect.logWarning('[po-profile] Failed to release profile source change subscription.', {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
    };
  };

  const addRoot = (root: ProfileSourcesScope): (() => void) => {
    if (disposed) return () => undefined;
    let active = true;
    let releaseCurrent: (() => void) | undefined;
    const stopFollowing = root.follow(PROFILE_SOURCES_CONTRACT, (sources) => {
      if (!active || disposed) return;
      releaseCurrent = acquire(sources);
      scheduleRefresh();
      return () => {
        releaseCurrent?.();
        releaseCurrent = undefined;
      };
    });
    const cleanup = (): void => {
      if (!active) return;
      active = false;
      rootCleanups.delete(cleanup);
      releaseCurrent?.();
      releaseCurrent = undefined;
      try {
        stopFollowing();
      } catch (error) {
        runLog(
          Effect.logWarning('[po-profile] Failed to stop following profile sources.', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    };
    rootCleanups.add(cleanup);
    return cleanup;
  };

  for (const root of roots) addRoot(root);

  return {
    addRoot,
    dispose() {
      if (disposed) return;
      disposed = true;
      scheduled = false;
      scheduleGeneration += 1;
      for (const cleanup of Array.from(rootCleanups)) cleanup();
      rootCleanups.clear();
      for (const entry of subscriptions.values()) {
        try {
          entry.stop();
        } catch (error) {
          runLog(
            Effect.logWarning('[po-profile] Failed to dispose profile source change subscription.', {
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
      subscriptions.clear();
    },
  };
}
