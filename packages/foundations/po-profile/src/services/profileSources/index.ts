// @scaffold-generated
import {
  type AgentProfile,
  inlineProfile,
  parseProfileBinding,
  parseProfileObjectives,
  type ProfileObjective,
} from '@agimon-ai/po-config/profiles';
import { BACKGROUND_CONTEXT, readTextIfExists, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { defineServiceContract, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect, Exit, type Path, References } from 'effect';

import { PROFILE_SOURCES_SERVICE } from '../../constants/profileSources';
import { skillRevision } from '../profileSkillStore';
import type { ContributedProfile, ProfileScope, ProfileSource, ProfileSources, SourcedProfile } from './type';

/** Runs a hook that may throw before it returns a promise, so both kinds of failure are one rejection. */
async function settle(run: () => Promise<void> | void): Promise<void> {
  await run();
}

/** Host-owned criteria for contributed profiles. Never send them to the provider or edit its persona. */
export async function loadSourceObjectives(path: Path.Path, fs: FileSystem, file: string) {
  let raw = await readTextIfExists(fs, file, BACKGROUND_CONTEXT);
  const entries = new Map<string, readonly ProfileObjective[] | null>();
  const stored: unknown = JSON.parse(raw ?? '{}');
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('Invalid profile objectives');
  for (const [key, value] of Object.entries(stored)) {
    entries.set(key, value === null ? null : parseProfileObjectives('stored profile', value));
  }
  const keyOf = (source: string, name: string, persona: string) => JSON.stringify([source, name, persona]);
  return {
    get: (source: string, name: string, persona: string) => entries.get(keyOf(source, name, persona)),
    async snapshot(sources: ProfileSources, source: string, name: string) {
      const entry = sources.listSourced().find((item) => item.profile.name === name);
      if (!entry || entry.sourceId !== source) throw new Error('Profile source changed. Read objectives again.');
      const key = keyOf(source, name, entry.profile.persona);
      const revision = await skillRevision(JSON.stringify([key, entry.profile.objectives]));
      return {
        revision,
        async save(next: readonly ProfileObjective[] | null, signal: AbortSignal) {
          const updated = JSON.stringify({ ...Object.fromEntries(entries), [key]: next });
          if ((await readTextIfExists(fs, file, BACKGROUND_CONTEXT)) !== raw)
            throw new Error('Stored objectives changed. Reload before editing.');
          signal.throwIfAborted();
          await writeFileAtomic(fs, file, updated, BACKGROUND_CONTEXT, path);
          raw = updated;
          entries.set(key, next);
          return skillRevision(JSON.stringify([key, next]));
        },
      };
    },
  };
}

class HostProfileSources implements ProfileSources {
  constructor(
    private readonly invocation?: typeof PoInvocation.Service,
    private readonly objectives?: Awaited<ReturnType<typeof loadSourceObjectives>>,
  ) {}

  private readonly sources = new Map<string, ProfileSource>();
  private readonly changeListeners = new Set<(added?: ProfileSource) => void>();

  private runLog(effect: Effect.Effect<void>): void {
    if (this.invocation) void this.invocation.runExit(effect);
    else Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(effect);
  }

  private emitChange(added?: ProfileSource): void {
    for (const listener of Array.from(this.changeListeners)) {
      try {
        listener(added);
      } catch {
        this.runLog(Effect.logWarning('[po-profile] Profile source change listener failed.'));
      }
    }
  }

  register(id: string, source: ProfileSource): () => void {
    if (this.sources.has(id)) throw new Error('Profile source is already registered');
    this.sources.set(id, source);
    let stopChange: (() => void) | undefined;
    try {
      stopChange = source.onChange?.(() => this.emitChange());
    } catch {
      this.runLog(Effect.logWarning('[po-profile] Profile source failed to subscribe to changes.', { sourceId: id }));
    }
    this.emitChange(source);
    let registered = true;
    return () => {
      if (!registered) return;
      registered = false;
      this.sources.delete(id);
      this.emitChange();
      try {
        stopChange?.();
      } catch {
        this.runLog(
          Effect.logWarning('[po-profile] Profile source failed to dispose change subscription.', { sourceId: id }),
        );
      }
      stopChange = undefined;
    };
  }

  list(scope?: ProfileScope): ContributedProfile[] {
    return this.listSourced(scope).map(({ profile }) => profile);
  }

  listSourced(scope?: ProfileScope): SourcedProfile[] {
    const byName = new Map<string, SourcedProfile>();
    for (const [sourceId, source] of this.sources) {
      if (scope?.workspaceId !== undefined) {
        let ready = true;
        try {
          ready = source.isScopeReady?.(scope) !== false;
        } catch {
          ready = false;
        }
        if (!ready) continue;
      }
      let inputs;
      try {
        inputs = source.list(scope);
      } catch {
        // The other sources still list. Ids only: a source's error may carry anything it put in it.
        this.runLog(Effect.logWarning('[po-profile] Profile source failed to list; skipping it.', { sourceId }));
        continue;
      }
      for (const input of inputs) {
        if (byName.has(input.name)) continue;
        try {
          const override = this.objectives?.get(sourceId, input.name, input.source);
          const profile = inlineProfile(
            override === undefined ? input : { ...input, objectives: override ?? undefined },
          );
          if (profile.personaPrompt)
            byName.set(profile.name, { sourceId, profile: { ...profile, personaPrompt: profile.personaPrompt } });
        } catch {
          // An invalid definition is skipped like an invalid directory profile.
          this.runLog(
            Effect.logWarning('[po-profile] Invalid contributed profile; skipping it.', {
              sourceId,
              profile: input.name,
            }),
          );
        }
      }
    }
    return [...byName.values()].sort((left, right) => left.profile.name.localeCompare(right.profile.name));
  }

  async ready(scope: ProfileScope | undefined, signal: AbortSignal, progress?: () => void): Promise<void> {
    const entries = [...this.sources].filter(([, source]) => source.ready !== undefined);
    if (!entries.length) return;
    let failed: string[];
    if (this.invocation) {
      const readiness = Effect.forEach(
        entries,
        ([id, source]) =>
          Effect.tryPromise({
            try: (active) => source.ready!(scope, active).finally(() => progress?.()),
            catch: () => id,
          }).pipe(Effect.match({ onFailure: (id) => [id], onSuccess: () => [] })),
        { concurrency: 8 },
      );
      const exit = await this.invocation.runExit(readiness, { signal });
      signal.throwIfAborted();
      if (Exit.isFailure(exit)) throw new Error('Profile sources unavailable');
      failed = exit.value.flat();
    } else {
      // The exported factory also serves standalone launchers without a mounted host.
      const results = await Promise.allSettled(
        entries.map(([, source]) => settle(() => source.ready?.(scope, signal)).finally(() => progress?.())),
      );
      failed = entries.filter((_, index) => results[index]?.status === 'rejected').map(([id]) => id);
    }
    // Source ids only: a rejection reason may carry anything the source put in it.
    if (failed.length) throw new Error(`Profile source not ready: ${failed.join(', ')}`);
  }

  async defaultProfile(scope: ProfileScope | undefined, signal: AbortSignal): Promise<string | undefined> {
    for (const source of this.sources.values()) {
      if (source.defaultProfile === undefined) continue;
      const chosen = await source.defaultProfile(scope, signal);
      if (chosen !== undefined) return chosen;
    }
    return undefined;
  }

  source(id: string): ProfileSource | undefined {
    return this.sources.get(id);
  }

  watchReady(scope: ProfileScope | undefined, signal: AbortSignal, listener: () => void): () => void {
    const start = (source: ProfileSource) => {
      if (!source.ready || signal.aborted) return;
      // A failed source need not be the one holding the requested profile.
      void settle(() => source.ready?.(scope, signal)).then(listener, () => listener());
    };
    const changed = (added?: ProfileSource) => {
      if (added) start(added);
      listener();
    };
    this.changeListeners.add(changed);
    // Snapshot before starting hooks: a hook may register a source and notify the listener itself.
    const initial = [...this.sources.values()];
    for (const source of initial) start(source);
    return () => this.changeListeners.delete(changed);
  }

  onChange(listener: () => void): () => void {
    const notify = () => listener();
    this.changeListeners.add(notify);
    return () => {
      this.changeListeners.delete(notify);
    };
  }

  isScopeReady(scope?: ProfileScope): boolean {
    for (const source of this.sources.values()) {
      try {
        if (source.isScopeReady?.(scope) === false) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  isSourceReady(sourceId: string, scope?: ProfileScope): 'ready' | 'unready' | 'missing' {
    const source = this.sources.get(sourceId);
    if (source === undefined) return 'missing';
    try {
      return source.isScopeReady?.(scope) === false ? 'unready' : 'ready';
    } catch {
      return 'unready';
    }
  }

  hasLoadFailure(scope?: ProfileScope, reference?: string): boolean {
    for (const source of this.sources.values()) {
      try {
        if (source.hasLoadFailure?.(scope, reference) === true) return true;
      } catch {
        return true;
      }
    }
    return false;
  }
}

/** Older registries expose only aggregate readiness and optional catalog notifications. */
export function watchProfileSources(
  sources: Pick<ProfileSources, 'watchReady' | 'ready' | 'onChange'>,
  scope: ProfileScope | undefined,
  signal: AbortSignal,
  listener: () => void,
): () => void {
  if (sources.watchReady) return sources.watchReady(scope, signal, listener);
  const stop = sources.onChange?.(listener);
  void settle(() => sources.ready(scope, signal)).then(listener, () => listener());
  return stop ?? (() => undefined);
}

export function createProfileSources(
  invocation?: typeof PoInvocation.Service,
  objectives?: Awaited<ReturnType<typeof loadSourceObjectives>>,
): ProfileSources {
  return new HostProfileSources(invocation, objectives);
}

/** Fill an empty file binding only from its own provider. Never import resource grants or env aliases. */
export function withProviderBrowser(
  profile: AgentProfile,
  sources: ProfileSources | undefined,
  scope?: ProfileScope,
): AgentProfile {
  const local = profile.integration;
  if (!scope?.workspaceId || !local || local.browser || Object.keys(local.secrets).length) return profile;
  const source = sources?.source(local.provider);
  if (!source?.browserBinding || source.isScopeReady?.(scope) === false) return profile;
  const raw = source.browserBinding(profile.name, scope);
  if (!raw) return profile;
  const binding = parseProfileBinding(raw);
  if (
    !binding.browser ||
    binding.provider !== local.provider ||
    binding.organizationId !== local.organizationId ||
    binding.mailboxId !== local.mailboxId ||
    binding.credentialRef !== local.credentialRef
  )
    return profile;
  const secrets = Object.fromEntries(
    Object.entries(binding.secrets).flatMap(([key, ref]) => {
      const purposes = ref.purposes.filter(
        (p) => p === 'browser' || (p === 'proxy' && key === binding.browser?.proxySecret),
      );
      return purposes.length ? [[key, { ...ref, purposes }]] : [];
    }),
  );
  return { ...profile, integration: parseProfileBinding({ ...local, browser: binding.browser, secrets }) };
}

/** File profiles win; a contributed profile only fills a name the file catalog does not hold. */
export function mergeProfiles(files: readonly AgentProfile[], sources: ProfileSources | undefined): AgentProfile[] {
  const names = new Set(files.map(({ name }) => name));
  const contributed = (sources?.list() ?? []).filter(({ name }) => !names.has(name));
  return [...files, ...contributed].sort((left, right) => left.name.localeCompare(right.name));
}

export function findProfile(
  files: readonly AgentProfile[],
  sources: ProfileSources | undefined,
  name: string,
): AgentProfile {
  const profile =
    files.find((candidate) => candidate.name === name) ?? sources?.list().find((candidate) => candidate.name === name);
  if (!profile) throw new Error(`Unknown profile: ${name}`);
  return profile;
}

/** Profiles plugins hold in memory, merged into the session catalog. Optional: absent means files only. */
export const PROFILE_SOURCES_CONTRACT = defineServiceContract<ProfileSources>()(PROFILE_SOURCES_SERVICE, {
  scope: 'host',
  description: 'Profiles plugins hold in memory, merged into the session profile catalog.',
});

/** A full `ProfileSources` over a partial one: optional members get their documented defaults. */
export class ProfileSourcesService implements ProfileSources {
  constructor(private readonly sources: ProfileSources) {}

  register(id: string, source: ProfileSource): () => void {
    return this.sources.register(id, source);
  }

  list(scope?: ProfileScope): ContributedProfile[] {
    return this.sources.list(scope);
  }

  listSourced(scope?: ProfileScope): SourcedProfile[] {
    return this.sources.listSourced(scope);
  }

  ready(scope: ProfileScope | undefined, signal: AbortSignal, progress?: () => void): Promise<void> {
    return this.sources.ready(scope, signal, progress);
  }

  defaultProfile(scope: ProfileScope | undefined, signal: AbortSignal): Promise<string | undefined> {
    return this.sources.defaultProfile(scope, signal);
  }

  source(id: string): ProfileSource | undefined {
    return this.sources.source(id);
  }

  watchReady(scope: ProfileScope | undefined, signal: AbortSignal, listener: () => void): () => void {
    return watchProfileSources(this.sources, scope, signal, listener);
  }

  onChange(listener: () => void): () => void {
    return this.sources.onChange?.(listener) ?? (() => undefined);
  }

  isScopeReady(scope?: ProfileScope): boolean {
    return this.sources.isScopeReady?.(scope) ?? true;
  }

  isSourceReady(sourceId: string, scope?: ProfileScope): 'ready' | 'unready' | 'missing' {
    if (this.sources.isSourceReady) return this.sources.isSourceReady(sourceId, scope);
    const source = this.sources.source(sourceId);
    if (source === undefined) return 'missing';
    try {
      return source.isScopeReady?.(scope) === false ? 'unready' : 'ready';
    } catch {
      return 'unready';
    }
  }

  hasLoadFailure(scope?: ProfileScope, reference?: string): boolean {
    return this.sources.hasLoadFailure?.(scope, reference) ?? false;
  }
}

/** Resolves the profile catalog scope for a workspace or session host context. */
export function sessionProfileScope(ctx: {
  readonly workspaceId?: string;
  readonly workspaceKind?: 'session';
}): ProfileScope | undefined {
  return ctx.workspaceId === undefined || ctx.workspaceKind === 'session'
    ? undefined
    : { workspaceId: ctx.workspaceId };
}

// Scoped views are short-lived. Background waits belong to the underlying registry.
const registries = new WeakMap<ProfileSources, ProfileSources>();

export function profileRegistry(sources: ProfileSources): ProfileSources {
  return registries.get(sources) ?? sources;
}

/** With a scope, every `list` call through the returned view reads as that workspace. */
export function readProfileSources(
  serverScope: Pick<PoServerScopeService, 'resolve'>,
  scope?: ProfileScope,
): ProfileSources | undefined {
  const sources = serverScope.resolve(PROFILE_SOURCES_CONTRACT);
  if (!sources || !scope) return sources;
  const view: ProfileSources = {
    register: (id, source) => sources.register(id, source),
    list: () => sources.list(scope),
    listSourced: () => sources.listSourced(scope),
    ready: (_ignored, signal, progress) => sources.ready(scope, signal, progress),
    watchReady: (_ignored, signal, listener) => watchProfileSources(sources, scope, signal, listener),
    defaultProfile: (_ignored, signal) => sources.defaultProfile(scope, signal),
    source: (id) => sources.source(id),
    ...(sources.onChange ? { onChange: (listener) => sources.onChange!(listener) } : {}),
    ...(sources.isScopeReady ? { isScopeReady: () => sources.isScopeReady!(scope) } : {}),
    ...(sources.isSourceReady ? { isSourceReady: (id) => sources.isSourceReady!(id, scope) } : {}),
    ...(sources.hasLoadFailure
      ? { hasLoadFailure: (_ignored, reference) => sources.hasLoadFailure!(scope, reference) }
      : {}),
  };
  registries.set(view, sources);
  return view;
}
