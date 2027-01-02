import { type AgentProfile, buildPersonaPromptAsync, discoverProfilesAsync } from '@agimon-ai/po-config/profiles';
import {
  PoHeadlessPromptAdmissionError,
  PoHeadlessStartupReadinessError,
  PoSessionSetupError,
  isPoHeadlessPromptAdmissionError,
  type PoHeadlessCommand,
  type PoHeadlessExecutionContext,
  type PoHeadlessHostService,
  type PoHeadlessHook,
} from '@agimon-ai/po-core/headless';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_PROFILE_IDENTITY_ENTRY_TYPE, profileOwnerKey } from '@agimon-ai/po-core/profileIdentity';
import type { PoWorkflowExpectedIdentity } from '@agimon-ai/po-core/workflow';
import { Context, Effect, type Path, References } from 'effect';

import { ProfileResolutionInterrupted } from '../../../../../dataTypes/profileResolutionErrors';
import {
  createDeadline,
  PROFILE_RESOLUTION_TIMEOUT_MS,
  profileWarningText,
  waitForSources,
} from '../../../../../services/profileResolution';
import type { ProfileRuntime } from '../../../../../services/profileRuntime/type';
import { findProfile, mergeProfiles } from '../../../../../services/profileSources';
import type { ProfileScope, ProfileSources } from '../../../../../services/profileSources/type';
import { PROFILE_COMMAND, profileItems, profileTitle } from '../../../../../services/profileText';
import { candidateOwnerIdentity } from '../../../../../services/sessionProfileIdentity';
import { matchesExpectedIdentity } from '../../../../../services/workspaceEngine';
import { type ProfileSessionState } from './profileSession';
import type { ProfileSessionRoot } from './profileSessionRoot';

type ProfileSourcesProvider = ProfileSources | (() => ProfileSources | undefined);

const resolveSources = (provider: ProfileSourcesProvider | undefined): ProfileSources | undefined =>
  typeof provider === 'function' ? provider() : provider;

type ProfileExecution = {
  readonly repoRoot: string;
  readonly configRoot?: string;
  readonly configHomeDirectory?: string;
  readonly configEnvironment?: Readonly<{ readonly PO_HOME?: string }>;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
};

type ProfileFileAccess = {
  readonly discover?: typeof discoverProfilesAsync;
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly homeDirectory?: string;
};

const discoverFiles = (access: ProfileFileAccess, execution: ProfileExecution) => {
  const profileRoot = execution.configRoot ?? execution.repoRoot;
  const homeDirectory = execution.configHomeDirectory ?? execution.environment?.HOME ?? access.homeDirectory;
  const profileEnv = execution.configEnvironment ?? execution.environment;
  if (!homeDirectory) throw new Error('Profile reads require an admitted home directory.');
  return (access.discover ?? discoverProfilesAsync)(
    access.fs,
    profileRoot,
    execution.signal ? withAbortSignal(execution.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT,
    homeDirectory,
    profileEnv,
    access.path,
  );
};

const loadFiles = async (access: ProfileFileAccess, execution: ProfileExecution) =>
  (await discoverFiles(access, execution)).profiles;

const resolveSelected = async (
  access: ProfileFileAccess,
  execution: ProfileExecution,
  sources: ProfileSourcesProvider | undefined,
  name: string,
) => findProfile(await loadFiles(access, execution), resolveSources(sources), name);

type PersonaExecution = ProfileExecution & { readonly selection: { readonly profile?: string } };

export async function readSelectedPersona(execution: PersonaExecution, root: ProfileSessionRoot): Promise<string> {
  const name = execution.selection.profile;
  if (!name) return '(no active profile)';
  const { state, profileScope, invocation } = root;
  const token = state.appliedSelectionToken;
  const owner = state.appliedOwner;
  const signal = execution.signal ? AbortSignal.any([execution.signal, root.signal]) : root.signal;
  const access = {
    discover: root.engine.discover,
    path: root.path,
    fs: root.fs,
    homeDirectory: root.hostHomeDirectory,
  };
  const discovery = await discoverFiles(access, { ...execution, signal });
  // File profiles take precedence in candidateOwnerIdentity. An unrelated plugin
  // refresh must not block the next generation for a local persona.
  const local = discovery.profiles.some((profile) => profile.name === name);
  if (!local) {
    // A catalog may still be publishing when the next model request follows a tool result.
    // Retry only readiness, never the turn or a stale persona. Keep the original owner and token.
    const ready = () => waitForSources(root.sources(), profileScope, signal, PROFILE_RESOLUTION_TIMEOUT_MS, invocation);
    let readiness = await ready();
    signal.throwIfAborted();
    if (readiness === 'failed' && state.appliedSelectionToken === token && execution.selection.profile === name) {
      readiness = await ready();
      signal.throwIfAborted();
    }
    if (readiness !== 'done') throw new Error('Profile sources unavailable');
  }
  const live = local ? undefined : root.sources();
  if (live?.isScopeReady?.(profileScope) === false) throw new Error('Profile sources unavailable');
  const candidate = await candidateOwnerIdentity(
    root.path,
    discovery.profiles,
    owner ? discovery.management() : undefined,
    live,
    profileScope,
    execution.configRoot ?? execution.repoRoot,
    name,
  );
  if (!candidate) throw new Error(`Unknown profile: ${name}`);
  if (owner && (!candidate.owner || profileOwnerKey(candidate.owner) !== profileOwnerKey(owner)))
    throw new Error('Profile owner changed');
  const prompt = await personaText(candidate.profile, access, signal);
  signal.throwIfAborted();
  if (state.appliedSelectionToken !== token || execution.selection.profile !== name)
    throw new Error('Profile selection changed');
  return prompt;
}

export async function previewSelectedPersona(
  execution: PersonaExecution,
  access: ProfileFileAccess,
  sources?: ProfileSourcesProvider,
): Promise<string> {
  const name = execution.selection.profile;
  if (!name) return '(no active profile)';
  const files = await loadFiles(access, execution);
  const live = resolveSources(sources);
  // A restored selection may precede its contributing source. Admission still owns
  // readiness; do not substitute a different persona or hide a genuinely missing profile.
  if (live?.isScopeReady?.() === false && !mergeProfiles(files, live).some((entry) => entry.name === name)) return '';
  return personaText(findProfile(files, live, name), access, execution.signal);
}

async function personaText(profile: AgentProfile, access: ProfileFileAccess, signal?: AbortSignal): Promise<string> {
  const prompt =
    profile.personaPrompt ??
    (await buildPersonaPromptAsync(
      access.fs,
      profile.personaRoot,
      profile.persona,
      signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT,
      access.path,
      profile.instructions,
    ));
  if (!prompt?.trim()) throw new Error(`Profile "${profile.name}" has no readable persona text`);
  return prompt;
}

function sameJournaled(
  journaled: ProfileSessionState['journaled'],
  profile: string | undefined,
  name: string | undefined,
  icon: string | undefined,
): boolean {
  return journaled !== undefined && journaled.profile === profile && journaled.name === name && journaled.icon === icon;
}

async function resolvePresentation(
  execution: PoHeadlessExecutionContext,
  sources: ProfileSourcesProvider | undefined,
  profile: string | undefined,
  state: ProfileSessionState,
  access: ProfileFileAccess,
): Promise<{ readonly name?: string; readonly icon?: string } | undefined> {
  if (profile === undefined) return undefined;
  if (state.currentPresentation?.profile === profile) {
    return {
      ...(state.currentPresentation.name === undefined ? {} : { name: state.currentPresentation.name }),
      ...(state.currentPresentation.icon === undefined ? {} : { icon: state.currentPresentation.icon }),
    };
  }
  return (await resolveSelected(access, execution, sources, profile)).identity;
}

async function journalIdentityNow(
  execution: PoHeadlessExecutionContext,
  sources: ProfileSourcesProvider | undefined,
  profile: string | undefined,
  state: ProfileSessionState,
  access: ProfileFileAccess,
): Promise<void> {
  const identity = await resolvePresentation(execution, sources, profile, state, access);
  execution.signal?.throwIfAborted();
  await execution.session.appendCustomEntry(PO_PROFILE_IDENTITY_ENTRY_TYPE, {
    profile: profile ?? null,
    ...(identity?.name === undefined ? {} : { name: identity.name }),
    ...(identity?.icon === undefined ? {} : { icon: identity.icon }),
  });
  state.journaled = {
    profile,
    ...(identity?.name === undefined ? {} : { name: identity.name }),
    ...(identity?.icon === undefined ? {} : { icon: identity.icon }),
  };
}

/**
 * Journals the marker once per selection/presentation: the command and the host both report a change, and the second
 * report finds it already journaled. Serialized via the session's non-poisoning journal queue.
 */
export async function publishSelectedIdentity(
  execution: PoHeadlessExecutionContext,
  sources: ProfileSourcesProvider | undefined,
  profile: string | undefined,
  state: ProfileSessionState,
  access: ProfileFileAccess,
): Promise<void> {
  await state.enqueueJournal(async () => {
    const identity = await resolvePresentation(execution, sources, profile, state, access);
    if (sameJournaled(state.journaled, profile, identity?.name, identity?.icon)) return;
    execution.signal?.throwIfAborted();
    await execution.session.appendCustomEntry(PO_PROFILE_IDENTITY_ENTRY_TYPE, {
      profile: profile ?? null,
      ...(identity?.name === undefined ? {} : { name: identity.name }),
      ...(identity?.icon === undefined ? {} : { icon: identity.icon }),
    });
    state.journaled = {
      profile,
      ...(identity?.name === undefined ? {} : { name: identity.name }),
      ...(identity?.icon === undefined ? {} : { icon: identity.icon }),
    };
  });
}

/** Shows why the session started without its profile, exactly once. A notice failure never blocks the session. */
export async function deliverProfileWarning(
  execution: PoHeadlessExecutionContext,
  state: ProfileSessionState,
  invocation?: typeof PoInvocation.Service,
): Promise<void> {
  const warning = state.warning;
  if (warning === undefined || state.warned) return;
  state.warned = true;
  try {
    await execution.client.notify({ level: 'warning', body: profileWarningText(warning) });
  } catch {
    const warningEffect = Effect.logWarning('[po-profile] Profile notice delivery unavailable.');
    if (invocation) void invocation.runExit(warningEffect);
    else Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(warningEffect);
  }
}

export function createProfileServerCommand(
  host: PoHeadlessHostService,
  state: ProfileSessionState,
  sources: ProfileSourcesProvider | undefined,
  lifetime: AbortSignal,
  access: ProfileFileAccess,
  scope?: ProfileScope,
  invocation?: typeof PoInvocation.Service,
  logContext: Context.Context<never> = Context.make(References.MinimumLogLevel, 'Info'),
): PoHeadlessCommand {
  return {
    name: PROFILE_COMMAND,
    description: 'Show or change the active Po profile.',
    selectionRecovery: true,
    async execute(args, execution) {
      const signal = AbortSignal.any([lifetime, ...(execution.signal ? [execution.signal] : [])]);
      if (signal.aborted) return;
      const t = state.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
      let files;
      try {
        files = await loadFiles(access, { ...execution, signal });
      } catch (error) {
        if (signal.aborted) return;
        throw error instanceof Error ? error : new Error('Profile files could not be read.', { cause: error });
      }
      if (signal.aborted) return;
      let requested = args.trim();
      const liveSources = resolveSources(sources);
      if (!requested || !mergeProfiles(files, liveSources).some(({ name }) => name === requested)) {
        let readiness;
        try {
          readiness = await waitForSources(liveSources, scope, signal, 5_000, invocation);
        } catch (error) {
          if (signal.aborted || error instanceof ProfileResolutionInterrupted) return;
          throw error instanceof Error ? error : new Error('Profile sources could not be read.', { cause: error });
        }
        if (signal.aborted) return;
        if (readiness !== 'done') {
          // A slow or failed notice must not consume the dialog claim's remaining lifetime.
          void Promise.resolve()
            .then(() =>
              execution.client.notify({
                level: 'info',
                body: t(
                  'profile.notice.someUnavailable',
                  'Some profiles are unavailable. Showing the ones that loaded.',
                ),
                localization: {
                  body: {
                    key: 'profile.notice.someUnavailable',
                    fallback: 'Some profiles are unavailable. Showing the ones that loaded.',
                  },
                },
              }),
            )
            .catch(() => {
              const warningEffect = Effect.logWarning('[po-profile] Profile notice delivery unavailable.');
              Effect.runSyncWith(logContext)(warningEffect);
            });
        }
      }
      const profiles = mergeProfiles(files, resolveSources(sources));
      if (!requested) {
        const selected = await execution.client.request({
          kind: 'select',
          title: profileTitle(execution.selection.profile, t),
          options: profileItems(profiles, t),
        });
        if (typeof selected !== 'string') return;
        requested = selected;
      }
      if (signal.aborted) return;
      if (requested && !profiles.some(({ name }) => name === requested))
        throw new Error(`Unknown profile: ${requested}`);
      const profile = requested || undefined;
      // None is always applied: a saved name that could not start leaves no profile active, and the pick records the choice.
      if (profile === undefined && execution.selection.profile === undefined) state.pendingExplicitClear = true;
      if (
        profile !== undefined &&
        profile === execution.selection.profile &&
        host.inspectCapabilities().ready &&
        !execution.session?.settingsSwitch?.hasActive?.()
      )
        return;
      try {
        if (profile && execution.session?.settingsSwitch) {
          await host.changeSelection(
            { axis: 'profile', profile },
            {
              async validate() {
                await resolveSelected(access, host.context, sources, profile);
              },
            },
          );
        } else await host.changeSelection({ axis: 'profile', profile });
      } catch (error) {
        if (isPoHeadlessPromptAdmissionError(error))
          throw new PoSessionSetupError({
            message: 'Profile integration is unavailable. Restore its credential or choose another profile.',
          });
        throw error instanceof Error ? error : new Error('Profile selection failed.', { cause: error });
      }
      // A coordinated pick is still provisional. The selection listener publishes identity on commit.
      if (!execution.session?.settingsSwitch) await publishSelectedIdentity(execution, sources, profile, state, access);
    },
  };
}
const IDENTITY_MISMATCH = 'Profile identity does not match the workflow allocation';

async function assertExpectedIdentity(
  runtime: ProfileRuntime | undefined,
  expected: PoWorkflowExpectedIdentity,
  matches: typeof matchesExpectedIdentity,
): Promise<void> {
  const before = runtime?.readSelection();
  if (before?.signal.aborted || !matches(before, expected)) throw new Error(IDENTITY_MISMATCH);
  await runtime?.ready();
  // The same generation must still be selected, un-invalidated and identical once initialization settled.
  const after = runtime?.readSelection();
  if (
    after?.generation !== before?.generation ||
    after?.signal !== before?.signal ||
    after?.signal.aborted ||
    !matches(after, expected)
  )
    throw new Error(IDENTITY_MISMATCH);
}

/**
 * Fail-closed admission. With expected workflow evidence, the actual selected profile and provider identity must
 * match it across ready(); this does not verify remote authorization or content freshness. Without it, only ready().
 */
export async function assertProfileReady(
  runtime: ProfileRuntime | undefined,
  expected?: PoWorkflowExpectedIdentity,
  matches = matchesExpectedIdentity,
): Promise<void> {
  try {
    if (expected === undefined) await runtime?.ready();
    else await assertExpectedIdentity(runtime, expected, matches);
  } catch (error) {
    // Ordinary hook failures are advisory. This is a fail-closed admission boundary.
    // Expected-identity failures carry a fixed message, never runtime or provider text.
    throw new PoHeadlessPromptAdmissionError({ cause: expected === undefined ? error : new Error(IDENTITY_MISMATCH) });
  }
}

/** A restored named profile is required, never an optional fallback to no profile. */
export async function assertRequiredProfileReady(
  runtime: ProfileRuntime | undefined,
  expectedProfile: string | undefined,
  selectedProfile: string | undefined,
  signal?: AbortSignal,
  invocation?: typeof PoInvocation.Service,
): Promise<void> {
  signal?.throwIfAborted();
  const before = runtime?.readSelection();
  if (
    runtime === undefined ||
    !expectedProfile ||
    selectedProfile !== expectedProfile ||
    before?.profileName !== expectedProfile ||
    before.signal.aborted
  )
    throw new PoHeadlessStartupReadinessError({ reason: 'selection' });
  const owner = signal === undefined ? before.signal : AbortSignal.any([signal, before.signal]);
  const deadline = createDeadline(owner, PROFILE_RESOLUTION_TIMEOUT_MS, invocation);
  try {
    const readiness = await deadline.within(() => runtime.ready());
    // Provider diagnostics may contain credentials. Expose only the typed, safe retry outcome.
    if (readiness.status !== 'done') throw new PoHeadlessStartupReadinessError({ reason: 'provider' });
  } catch (error) {
    signal?.throwIfAborted();
    if (before.signal.aborted) throw new PoHeadlessStartupReadinessError({ reason: 'selection' });
    throw error instanceof Error ? error : new Error('Profile readiness check failed.', { cause: error });
  } finally {
    deadline.dispose();
  }
  signal?.throwIfAborted();
  const after = runtime.readSelection();
  if (
    after.profileName !== expectedProfile ||
    after.generation !== before.generation ||
    after.signal !== before.signal ||
    after.signal.aborted
  )
    throw new PoHeadlessStartupReadinessError({ reason: 'selection' });
}

export function createProfileIdentityHook(
  state: ProfileSessionState,
  access: ProfileFileAccess,
  sources?: ProfileSourcesProvider,
): PoHeadlessHook<'session_start'> {
  return {
    event: 'session_start',
    async handle(_event, execution) {
      await state.enqueueJournal(async () => {
        // The first marker of a session is always journaled; later ones are journaled as selections change.
        await journalIdentityNow(execution, sources, execution.selection.profile, state, access);
        state.started = true;
        if (state.pendingIdentitySync) {
          state.pendingIdentitySync = false;
          const active = execution.selection.profile;
          const current = state.currentPresentation?.profile === active ? state.currentPresentation : undefined;
          if (!sameJournaled(state.journaled, active, current?.name, current?.icon)) {
            await journalIdentityNow(execution, sources, active, state, access);
          }
        }
      });
      await deliverProfileWarning(execution, state);
    },
  };
}
