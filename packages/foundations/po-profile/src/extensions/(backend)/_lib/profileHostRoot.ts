import { globalSettingsCachePath, globalSettingsPeople } from '@agimon-ai/po-config/config';
import { loadProfilesAsync } from '@agimon-ai/po-config/profiles';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, readTextIfExists, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { PoInvocation, runCleanups } from '@agimon-ai/po-core/pluginAbi';
import type { PoProfileLaunchGrantsService, ProfileProviderChecksService } from '@agimon-ai/po-core/profileIdentity';
import {
  PO_FS_CONTRACT,
  PO_HUMAN_IDENTITY_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
  type PoServiceContract,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_SCOPED_CONTRACT, usePoDb, type ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { Cause, Deferred, Effect, Exit, Path } from 'effect';

import { PROFILE_SCRIPTS_DIRECTORY } from '../../../constants/profileScripts';
import { PROFILE_SKILLS_DIRECTORY } from '../../../constants/profileSkills';
import { ProfileUnavailableError } from '../../../dataTypes/profileResolutionErrors';
import { PROFILE_CALENDAR_ROOT_CONTRACT, PROFILE_WAKE_ROOT_CONTRACT } from '../../../services/externalContracts';
import { createPersonProfile, PERSON_PROFILE_CONTRACT } from '../../../services/personProfile';
import { createProfileActivity, PROFILE_ACTIVITY_CONTRACT } from '../../../services/profileActivity';
import type { ProfileActivity } from '../../../services/profileActivity/type';
import { createProfileAdmin, PROFILE_ADMIN_CONTRACT } from '../../../services/profileAdmin';
import {
  createProfileEnrichmentHookRegistry,
  PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT,
  type ProfileEnrichmentHookRegistry,
} from '../../../services/profileEnrichment';
import { createProfileLaunchGrants, PO_PROFILE_LAUNCH_GRANTS_CONTRACT } from '../../../services/profileLaunchGrants';
import {
  createPersonProfileStore,
  PROFILE_MEMORY_POLICY_CONTRACT,
  createProfileMemoryStore,
  PROFILE_MEMORY_STORE_CONTRACT,
  profileMemoryEnabled,
} from '../../../services/profileMemoryStore';
import { createProfileScriptStore, PROFILE_SCRIPT_STORE_CONTRACT } from '../../../services/profileScriptStore';
import { createProfileSecrets, PROFILE_SECRETS_CONTRACT } from '../../../services/profileSecrets';
import type { ProfileSecrets } from '../../../services/profileSecrets/type';
import { createProfileSkillStore, PROFILE_SKILL_STORE_CONTRACT } from '../../../services/profileSkillStore';
import {
  createProfileSources,
  loadSourceObjectives,
  findProfile,
  PROFILE_SOURCES_CONTRACT,
} from '../../../services/profileSources';
import type { ProfileSources } from '../../../services/profileSources/type';
import { createProfileProviderChecks, PROFILE_PROVIDER_CHECK_CONTRACT } from '../../../services/workflowIdentity';

/** What the host's routed files share. Optional services are read per call through `scope`. */
export interface ProfileHostRoot {
  readonly host: PoServerHostService;
  readonly scope: PoServerScopeService;
  readonly fs: FileSystem;
  readonly secrets: ProfileSecrets;
  readonly sources: ProfileSources;
  readonly enrichmentHooks: ProfileEnrichmentHookRegistry;
  readonly activity: ProfileActivity;
  readonly launchGrants: PoProfileLaunchGrantsService;
  readonly providerChecks: ProfileProviderChecksService;
  /** Aborted when the host root closes. */
  readonly signal: AbortSignal;
}

function bindIdentity(scope: PoServerScopeService, people: ReturnType<typeof createPersonProfile>) {
  return scope.provide(PO_HUMAN_IDENTITY_CONTRACT, {
    async resolve(actor) {
      const profile = await people.read(actor.kind === 'member' ? actor : actor.person);
      return { profileId: profile.id, name: profile.name };
    },
  });
}

/** Durable people and, when enabled, memory: one shared store per host. Returns the releases in mount order. */
async function mountPeople(
  path: Path.Path,
  scope: PoServerScopeService,
  fs: FileSystem,
  database: ScopedPoDbNamespace,
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<(() => Promise<void>)[]> {
  const policy = scope.resolve(PROFILE_MEMORY_POLICY_CONTRACT);
  const current = () => scope.resolve(PROFILE_MEMORY_POLICY_CONTRACT) === policy && policy?.enabled === true;
  const binding = policy?.authority;
  const authority = binding && {
    orgId: binding.orgId,
    personKey: binding.personKey,
    incarnation: binding.incarnation,
    grant: (profile: string) => (current() ? binding.grant(profile) : undefined),
    owner: (profile: string) => current() && binding.owner(profile),
    revoke: (profile: string) => binding.revoke(profile),
  };
  const options = { database, ...(authority ? { authority } : {}) };
  const memory = profileMemoryEnabled(scope) ? await createProfileMemoryStore(options) : undefined;
  const store = memory ?? (await createPersonProfileStore(options));
  const releases: (() => Promise<void>)[] = [];
  try {
    if (memory) releases.push(await scope.provide(PROFILE_MEMORY_STORE_CONTRACT, memory));
    if (!scope.resolve(PERSON_PROFILE_CONTRACT)) {
      const cachePath = globalSettingsCachePath(homeDirectory, environment, path);
      const people = createPersonProfile({
        store,
        // Read per lookup: the host refreshes this cache every ten minutes. Unreadable means the host profile.
        globalPeople: async () =>
          globalSettingsPeople(await readTextIfExists(fs, cachePath, BACKGROUND_CONTEXT).catch(() => undefined)),
      });
      releases.push(await scope.provide(PERSON_PROFILE_CONTRACT, people));
      releases.push(await bindIdentity(scope, people));
    }
  } catch (error) {
    await runCleanups([...releases.reverse(), () => store.close()], 'Profile people cleanup failed.');
    throw error instanceof Error ? error : new Error('Failed to mount profile host services', { cause: error });
  }
  releases.unshift(() => store.close());
  return releases;
}

/**
 * The host's profile services: secrets, sources, activity, the one administration, skill and script stores, and
 * people with memory. Each is bound on the host scope, so workspaces and sessions resolve the same instances.
 */
export const buildProfileHostRoot = Effect.gen(function* () {
  const path = yield* Path.Path;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;

  const environment = Object.freeze({ ...host.context.environment });
  const stopped = new AbortController();
  const signal = stopped.signal;
  const releases: (() => void | Promise<void> | Effect.Effect<void>)[] = [];
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      stopped.abort();
      const errors: unknown[] = [];
      for (const release of releases.reverse()) {
        const exit = yield* Effect.exit(
          Effect.suspend(() => {
            const result = release();
            if (Effect.isEffect(result)) return result;
            return result === undefined ? Effect.void : Effect.promise(() => result);
          }),
        );
        if (Exit.isFailure(exit)) errors.push(Cause.squash(exit.cause));
      }
      if (errors.length) return yield* Effect.die(new AggregateError(errors, 'Profile host cleanup failed.'));
    }),
  );
  // A different plugin build cannot lease the ancestor's root. Rebuild only its view,
  // never the host bindings or database stores, in the descendant's lifetime.
  if (scope.level !== 'host') {
    const secrets = scope.resolve(PROFILE_SECRETS_CONTRACT);
    const sources = scope.resolve(PROFILE_SOURCES_CONTRACT);
    const enrichmentHooks = scope.resolve(PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT);
    const activity = scope.resolve(PROFILE_ACTIVITY_CONTRACT);
    const launchGrants = scope.resolve(PO_PROFILE_LAUNCH_GRANTS_CONTRACT);
    const providerChecks = scope.resolve(PROFILE_PROVIDER_CHECK_CONTRACT);
    if (!enrichmentHooks || !secrets || !sources || !activity || !launchGrants || !providerChecks) {
      return yield* Effect.fail(
        new ProfileUnavailableError({ message: 'Profile host services must be mounted before the descendant root.' }),
      );
    }
    const view: ProfileHostRoot = {
      host,
      scope,
      fs,
      secrets,
      sources,
      enrichmentHooks,
      activity,
      launchGrants,
      providerChecks,
      signal,
    };
    return view;
  }

  const provide = <T>(contract: PoServiceContract<T>, value: T) =>
    Effect.promise(async () => {
      releases.push(await scope.provide(contract, value));
    });

  const homeDirectory = host.context.homeDirectory;
  const sourceObjectives = homeDirectory
    ? yield* Effect.promise(() =>
        loadSourceObjectives(
          path,
          fs,
          path.join(poHomeDirectory(homeDirectory, environment, path), 'profile-objectives.json'),
        ).catch(() => {
          host.context.onNotice(
            '[po-profile] Stored plugin objectives unavailable. Objective changes for plugin profiles disabled.',
          );
          return undefined;
        }),
      )
    : undefined;
  const invocation = yield* PoInvocation;
  const sources = createProfileSources(invocation, sourceObjectives);
  const activity = createProfileActivity();
  const secrets = createProfileSecrets({
    readBinding: async (cwd, profile, requestedHome) => {
      const homeDirectory = requestedHome ?? environment.HOME ?? host.context.homeDirectory;
      if (!homeDirectory)
        throw new ProfileUnavailableError({ message: 'Profile reads require an admitted home directory.' });
      const files = await loadProfilesAsync(
        fs,
        cwd,
        withAbortSignal(signal, BACKGROUND_CONTEXT),
        homeDirectory,
        environment,
        path,
      );
      signal.throwIfAborted();
      return findProfile(files, sources, profile).integration;
    },
  });
  if (homeDirectory) {
    // One store per host, so a skill or script saved in one session reaches the others on this server.
    const home = poHomeDirectory(homeDirectory, environment, path);
    yield* provide(
      PROFILE_SKILL_STORE_CONTRACT,
      createProfileSkillStore({
        path,
        fs,
        directory: path.join(home, PROFILE_SKILLS_DIRECTORY),
        context: BACKGROUND_CONTEXT,
      }),
    );
    yield* provide(
      PROFILE_SCRIPT_STORE_CONTRACT,
      createProfileScriptStore({
        path,
        fs,
        directory: path.join(home, PROFILE_SCRIPTS_DIRECTORY),
        context: BACKGROUND_CONTEXT,
      }),
    );
    // Hosted people remain authoritative even when the local database is unavailable.
    const hosted = scope.resolve(PERSON_PROFILE_CONTRACT);
    if (hosted) releases.push(yield* Effect.promise(() => bindIdentity(scope, hosted)));
    const first = yield* Deferred.make<void>();
    const settle = () => {
      Deferred.doneUnsafe(first, Exit.void);
    };
    let active: Deferred.Deferred<void> | undefined;
    const stop = usePoDb(scope, {
      onBind: async (namespace) => {
        const cleanup = await mountPeople(path, scope, fs, namespace, homeDirectory, environment);
        const closed = Deferred.makeUnsafe<void>();
        active = closed;
        settle();
        return async () => {
          try {
            await runCleanups(cleanup.reverse(), 'Profile people cleanup failed.');
          } finally {
            Deferred.doneUnsafe(closed, Exit.void);
          }
        };
      },
      onUnavailable: (message, error) => {
        host.context.onNotice('[po-profile] ' + message + (error instanceof Error ? ': ' + error.message : ''));
        settle();
      },
    });
    releases.push(() =>
      Effect.gen(function* () {
        stop();
        if (active) yield* Deferred.await(active);
      }),
    );
    if (scope.resolve(PO_DB_SCOPED_CONTRACT)) yield* Deferred.await(first);
    // One administration per host. Calendar, Wake, memory and scripts are read per call: they may rebind.
    yield* provide(
      PROFILE_ADMIN_CONTRACT,
      createProfileAdmin({
        path,
        fs,
        homeDirectory,
        environment,
        context: BACKGROUND_CONTEXT,
        signal,
        invocation,
        sources: () => sources,
        sourceObjectives,
        activity: () => activity,
        calendar: () => scope.resolve(PROFILE_CALENDAR_ROOT_CONTRACT),
        wake: () => scope.resolve(PROFILE_WAKE_ROOT_CONTRACT),
        memory: () => scope.resolve(PROFILE_MEMORY_STORE_CONTRACT),
        scripts: () => scope.resolve(PROFILE_SCRIPT_STORE_CONTRACT),
        log: (record) => host.context.onNotice(`[po-profile] Profile admin write: ${JSON.stringify(record)}`),
      }),
    );
  } else {
    host.context.onNotice(
      '[po-profile] No host home directory: profile stores, people and administration are not bound.',
    );
  }

  const launchGrants = createProfileLaunchGrants({
    path,
    fs,
    ...(homeDirectory === undefined ? {} : { homeDirectory }),
    environment,
    signal,
  });

  const providerChecks = createProfileProviderChecks();

  // Named, so the declaration emit refers to ProfileHostRoot instead of inlining AbortSignal.
  const value: ProfileHostRoot = {
    host,
    scope,
    fs,
    secrets,
    sources,
    enrichmentHooks: createProfileEnrichmentHookRegistry(),
    activity,
    launchGrants,
    providerChecks,
    signal,
  };
  return value;
});
