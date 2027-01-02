import {
  type AgentProfile,
  expandPlaybooksAsync,
  parseProfileVaultSecrets,
  readPersonaFilesAsync,
} from '@agimon-ai/po-config/profiles';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  PoHeadlessPromptAdmissionError,
  type PoHeadlessHostService,
  type PoHeadlessSelection,
} from '@agimon-ai/po-core/headless';
import type { PoAppliedProfileIdentity } from '@agimon-ai/po-core/hubChannel';
import { operationalQuery, PO_INTELLIGENCE_AUTHORITY_CONTRACT } from '@agimon-ai/po-core/intelligence';
import { PO_INTELLIGENCE_CONTRACT } from '@agimon-ai/po-core/intelligence';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_PERSON_TIME_ZONE_CONTRACT, type PoPersonTimeZone } from '@agimon-ai/po-core/personTimeZone';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { PoInvocation, runCleanups, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { isProvenOwnerIdentity, profileOwnerKey } from '@agimon-ai/po-core/profileIdentity';
import {
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SESSION_FILES_CONTRACT,
  PO_SESSION_LIFECYCLE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
  type PoSessionLifecycle,
} from '@agimon-ai/po-core/serverPlugin';
import { Path, Effect } from 'effect';

import { PROFILE_MEMORY_NAMESPACE_SOURCE } from '../../../../../constants/profileMemory';
import { ProfileRestoreError, ProfileUnavailableError } from '../../../../../dataTypes/profileResolutionErrors';
import { CLOUD_CREDENTIALS_CONTRACT } from '../../../../../services/cloudCredentials';
import {
  PROFILE_ENVIRONMENT_CONTRACT,
  PROFILE_SESSION_ENVIRONMENT_CONTRACT,
  PROFILE_VAULT_SESSION_PROFILE_CONTRACT,
  type ProfileEnvironmentReader,
  type ProfileSessionEnvironmentReader,
} from '../../../../../services/externalContracts';
import {
  createProfileIntelligenceContributor,
  createProfileSessionTenancyVerifier,
} from '../../../../../services/intelligenceContribution';
import { profileSource } from '../../../../../services/operationalSource';
import { PERSON_PROFILE_CONTRACT } from '../../../../../services/personProfile';
import { PROFILE_ACTIVITY_CONTRACT } from '../../../../../services/profileActivity';
import type { ProfileActivity } from '../../../../../services/profileActivity/type';
import { PROFILE_ADMIN_CONTRACT } from '../../../../../services/profileAdmin';
import { createProfileObjectivesNamespace, registerProfileAdmin } from '../../../../../services/profileAdminNamespace';
import { createProfileEnrichmentView } from '../../../../../services/profileEnrichment';
import { createProfileMemoryNamespace } from '../../../../../services/profileMemoryNamespace';
import type { ProfileMemoryNamespaceOptions } from '../../../../../services/profileMemoryNamespace/type';
import { PROFILE_MEMORY_STORE_CONTRACT, profileMemoryEnabled } from '../../../../../services/profileMemoryStore';
import {
  PROFILE_INITIAL_OUTCOME_CONTRACT,
  PROFILE_RESOLUTION_TIMEOUT_MS,
  readInitialProfileOutcome,
  resolveInitialProfile,
  waitForSources,
} from '../../../../../services/profileResolution';
import type { InitialProfileOutcome, ProfileIntent } from '../../../../../services/profileResolution/type';
import { createSessionProfileRuntime } from '../../../../../services/profileRuntime';
import type {
  ProfileBrowserResources,
  ProfileRuntime,
  ProfileRuntimeSelectCapture,
  ProfileRuntimeSnapshot,
} from '../../../../../services/profileRuntime/type';
import {
  PROFILE_SCRIPT_STORE_CONTRACT,
  readSavedRun,
  registerProfileScripts,
} from '../../../../../services/profileScriptStore';
import { publishProfileSkills, takenSkillNames } from '../../../../../services/profileSkillPublisher';
import { PROFILE_SKILL_STORE_CONTRACT } from '../../../../../services/profileSkillStore';
import {
  findProfile,
  mergeProfiles,
  PROFILE_SOURCES_CONTRACT,
  readProfileSources,
  sessionProfileScope,
  withProviderBrowser,
} from '../../../../../services/profileSources';
import type { ProfileScope, ProfileSources } from '../../../../../services/profileSources/type';
import { PROFILE_TENANCY_CONTRACT } from '../../../../../services/profileTenancy';
import { candidateOwnerIdentity, resolveOwnerProfileIdentity } from '../../../../../services/sessionProfileIdentity';
import { bindPoWorkflowIdentity, PROFILE_PROVIDER_CHECK_CONTRACT } from '../../../../../services/workflowIdentity';
import { WorkspaceEngine } from '../../../../../services/workspaceEngine';
import { participantIds } from './personContext';
import { assertRequiredProfileReady } from './profileServer';
import { publishSelectedIdentity } from './profileServer';
import { createProfileSessionState, type ProfilePresentation, type ProfileSessionState } from './profileSession';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export const PROFILE_SESSION_ROOT_ID = '@agimon-ai/po-profile/session';
export type ProfileSessionRootId = PoRootIdentity<typeof PROFILE_SESSION_ROOT_ID>;

function selectionSettings({
  preset,
  domains,
  instructions,
  model,
  thinking,
  roles,
  content,
  objectives,
  routines,
  wake,
}: AgentProfile) {
  return {
    ...(preset === undefined ? {} : { preset }),
    ...(domains === undefined ? {} : { domains }),
    ...(instructions === undefined ? {} : { instructions }),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(roles === undefined ? {} : { roles }),
    ...(content === undefined ? {} : { content }),
    ...(routines === undefined ? {} : { routines }),
    ...(objectives === undefined ? {} : { objectives }),
    ...(wake === undefined ? {} : { wake }),
  };
}

const describe = (detail: unknown): string =>
  detail === undefined ? '' : `: ${detail instanceof Error ? detail.message : JSON.stringify(detail)}`;

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalValue(entry);
    }
    return sorted;
  }
  return value;
}

function canonicalEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalValue(left)) === JSON.stringify(canonicalValue(right));
}

function samePresentation(left: ProfilePresentation | undefined, right: ProfilePresentation | undefined): boolean {
  return left?.profile === right?.profile && left?.name === right?.name && left?.icon === right?.icon;
}

function matchesAppliedCapture(
  engine: typeof WorkspaceEngine.Service,
  applied: ProfileRuntimeSnapshot,
  appliedBrowserResources: ProfileBrowserResources | undefined,
  capture: ProfileRuntimeSelectCapture,
): boolean {
  try {
    const nextSecrets = capture.secrets === undefined ? undefined : parseProfileVaultSecrets(capture.secrets);
    if (
      nextSecrets &&
      Object.keys(nextSecrets).some((name) => capture.binding?.secrets && Object.hasOwn(capture.binding.secrets, name))
    ) {
      return false;
    }
    const nextIntegration = capture.binding === undefined ? undefined : engine.parseProfileBinding(capture.binding);
    const nextGrants = nextIntegration?.browserResources?.filter((name) => capture.browserGrants?.includes(name)) ?? [];
    const nextBrowserResources = Object.fromEntries(
      nextGrants.map((name) => [name, { mode: 'extension', profileName: 'po-shared-' + name }]),
    );
    return (
      applied.playbookHash === capture.playbookHash &&
      canonicalEqual(applied.integration, nextIntegration) &&
      canonicalEqual(applied.secrets, nextSecrets) &&
      canonicalEqual(applied.env, capture.env) &&
      canonicalEqual(applied.settings, capture.settings) &&
      canonicalEqual(appliedBrowserResources ?? {}, nextBrowserResources)
    );
  } catch {
    return false;
  }
}

/** What the session's hooks, command, resources and route share. */
export interface ProfileSessionRoot {
  readonly engine: typeof WorkspaceEngine.Service;
  readonly invocation?: typeof PoInvocation.Service;

  readonly agent: PoHeadlessHostService;
  readonly host: PoServerHostService;
  readonly scope: PoServerScopeService;
  readonly path: Path.Path;
  readonly fs: FileSystem;
  /** The home directory the host admitted, for reads that resolve their own. */
  readonly hostHomeDirectory: string | undefined;
  readonly profileScope: ProfileScope | undefined;
  readonly state: ProfileSessionState;
  readonly runtime: ProfileRuntime;
  /** Aborted when the session root closes. */
  readonly signal: AbortSignal;
  /** Read per call: the host's sources may be rebound while the session runs. */
  readonly sources: () => ProfileSources | undefined;
  /** Replaces the generation-scoped readiness gate, disposing any prior registration. */
  readonly replaceReadinessGate?: (dispose: (() => void) | undefined) => void;
}

export const buildProfileSessionRoot = Effect.gen(function* () {
  const engine = yield* WorkspaceEngine;
  const path = yield* Path.Path;
  const invocation = yield* PoInvocation;
  const agent = yield* PoHeadlessHost;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const serverScope = yield* PO_SERVER_SCOPE_CONTRACT;
  const fs = yield* PO_FS_CONTRACT;
  const warn = (message: string, detail?: unknown): void =>
    host.context.onNotice(`[po-profile] ${message}${describe(detail)}`);
  const stopped = new AbortController();
  const signal = stopped.signal;
  const execution = agent.context;
  const scope = sessionProfileScope(host.context);
  const state = createProfileSessionState();
  const readSources = () => readProfileSources(serverScope, scope);
  const profileRoot = execution.configRoot ?? execution.repoRoot;
  const homeDirectory = execution.configHomeDirectory ?? execution.environment.HOME ?? host.context.homeDirectory;
  const profileEnv = execution.configEnvironment ?? execution.environment;
  if (!homeDirectory)
    return yield* Effect.fail(
      new ProfileUnavailableError({ message: 'Profile session requires a host home directory.' }),
    );
  const loadSnapshot = async () => {
    const discovery = await engine.discover(
      fs,
      profileRoot,
      withAbortSignal(signal, BACKGROUND_CONTEXT),
      homeDirectory,
      profileEnv,
      path,
    );
    try {
      return { files: discovery.profiles, managed: discovery.management() };
    } catch (error) {
      warn('Profile management catalog could not be loaded.', error);
      return { files: discovery.profiles, managed: undefined };
    }
  };
  let { files, managed } = yield* Effect.tryPromise({
    try: loadSnapshot,
    catch: (cause) =>
      new ProfileUnavailableError({
        message: cause instanceof Error ? cause.message : 'Profile files could not be loaded.',
        cause,
      }),
  });
  const readProfile = (profileName: string) => findProfile(files, readSources(), profileName);

  // A launching host that already decided publishes its outcome before the session starts.
  const handoff = readInitialProfileOutcome(serverScope);
  let expectedOwnerToVerify: PoAppliedProfileIdentity | undefined = handoff?.expectedOwner;
  let publishOutcome: ((outcome: InitialProfileOutcome) => void) | undefined;

  const applyHandoff = async (
    selection: PoHeadlessSelection,
    outcome: InitialProfileOutcome,
  ): Promise<PoHeadlessSelection> => {
    state.warning = outcome.warning;
    const name = outcome.resolvedProfile;
    if (name === undefined) return { ...selection, profile: undefined };
    if (outcome.expectedOwner !== undefined) {
      const candidate = await candidateOwnerIdentity(path, files, managed, readSources(), scope, profileRoot, name);
      if (
        candidate?.owner === undefined ||
        !isProvenOwnerIdentity(candidate.owner) ||
        profileOwnerKey(candidate.owner) !== profileOwnerKey(outcome.expectedOwner)
      ) {
        throw new ProfileRestoreError({ code: 'profile-changed' });
      }
      return { ...selection, profile: name };
    }
    // The sources are read again here: one that dropped the profile since the launcher looked leaves no profile to apply.
    if (mergeProfiles(files, readSources()).some((profile) => profile.name === name))
      return { ...selection, profile: name };
    if (outcome.required) throw new ProfileRestoreError({ code: 'profile-changed' });
    state.warning = { code: 'missing', requested: name };
    return { ...selection, profile: undefined };
  };

  // Without a handoff nobody could say whether the session asked for no profile, so only a missing name is requested.
  const resolveStartup = async (selection: PoHeadlessSelection): Promise<PoHeadlessSelection> => {
    const intent: ProfileIntent =
      selection.profile === undefined ? { kind: 'unspecified' } : { kind: 'named', name: selection.profile };
    // Every session starts here, the edge included, so read the files through the bound platform.
    const outcome = await resolveInitialProfile(files, readSources(), {
      invocation,
      intent,
      scope,
      signal,
    });
    state.warning = outcome.warning;
    publishOutcome?.(outcome);
    return { ...selection, profile: outcome.resolvedProfile };
  };

  const unregisterResolver = agent.registerInitialSelectionResolver((selection) =>
    handoff === undefined ? resolveStartup(selection) : applyHandoff(selection, handoff),
  );
  // The host validates the restored name before applying its first selection.
  let environmentBinding: { provider: ProfileEnvironmentReader; active: boolean } | undefined;
  const playbookHashes = new Map<string, string>();
  const sha256Hex = async (text: string): Promise<string> => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  };
  const computePlaybookHash = async (profile: AgentProfile): Promise<string> => {
    if (profile.personaPrompt !== undefined) return sha256Hex(profile.personaPrompt);
    const io = withAbortSignal(signal, BACKGROUND_CONTEXT);
    const personaFiles = await readPersonaFilesAsync(
      fs,
      profile.personaRoot,
      profile.persona,
      io,
      path,
      profile.instructions,
    );
    const agents = personaFiles.find((entry) => entry.file === 'AGENTS.md')?.text ?? '';
    // The playbooks are part of the prompt, so an edit to one changes the hash too.
    return sha256Hex(await expandPlaybooksAsync(fs, profile.personaRoot, agents, io, path));
  };
  const verifySessionTenancy = createProfileSessionTenancyVerifier({
    readTenancy: () => serverScope.resolve(PROFILE_TENANCY_CONTRACT),
    readStarter: () => host.context.startedBy,
    readAppliedOwner: () => (isProvenOwnerIdentity(state.appliedOwner) ? state.appliedOwner : undefined),
    readWorkspaceId: () => host.context.workspaceId,
    readSessionId: () => execution.sessionId,
    signal,
  });
  const view = createProfileEnrichmentView(serverScope);
  yield* Effect.addFinalizer(() => Effect.sync(() => view.dispose()));
  const runtime = createSessionProfileRuntime({
    enrichment: {
      view,
      workspaceId: host.context.workspaceId ?? '',
      sessionId: execution.sessionId,
      readLegacy: (profileName) => withProviderBrowser(readProfile(profileName), readSources(), scope).integration,
    },
    parseBinding: engine.parseProfileBinding,
    runLog: (effect) => void invocation.runExit(effect),
    get cloudCredentials() {
      return serverScope.resolve(CLOUD_CREDENTIALS_CONTRACT);
    },
    readBinding: (profileName) => readProfile(profileName).integration,
    readEnv: (profileName) => readProfile(profileName).env,
    readSettings: (profileName) => selectionSettings(readProfile(profileName)),
    readPlaybookHash: (profileName) => playbookHashes.get(profileName),
    readSecrets: (profileName) => readProfile(profileName).secrets,
    readVault: async (namespace, key, requestSignal) => {
      requestSignal.throwIfAborted();
      const binding = environmentBinding;
      if (!binding?.active || namespace !== 'secrets' || !/^[A-Z][A-Z0-9_]{0,63}$/u.test(key)) {
        throw new ProfileUnavailableError({ message: 'Profile vault is unavailable' });
      }
      const record = await binding.provider.get(namespace, key);
      requestSignal.throwIfAborted();
      if (!binding.active) throw new ProfileUnavailableError({ message: 'Profile vault is unavailable' });
      return record?.value;
    },
    verifyAppliedTenancy: (snapshot, authority, requestSignal) =>
      verifySessionTenancy(snapshot, {
        authority,
        now: new Date().toISOString(),
        signal: requestSignal,
      }),
  });
  // The vault's profile layers follow the applied profile. Selected but not yet applied reads as unverified.
  const vaultProfileListeners = new Set<() => void>();
  const notifyVaultProfile = () => {
    for (const listener of vaultProfileListeners) {
      try {
        listener();
      } catch (error) {
        warn('A vault profile listener failed.', error);
      }
    }
  };
  const vaultProfile = {
    current() {
      if (selectedProfile === undefined) return undefined;
      const owner = state.appliedOwner;
      const key = owner === undefined ? 'name:' + selectedProfile : 'owner:' + profileOwnerKey(owner);
      return { key, verified: hasAppliedSelection && !signal.aborted };
    },
    subscribe(listener: () => void) {
      vaultProfileListeners.add(listener);
      return () => {
        vaultProfileListeners.delete(listener);
      };
    },
  };
  // The selected profile's own zone outranks the device zone the session hears from clients.
  let selectedProfile: string | undefined;
  let selectedTimeZone: string | undefined;
  let appliedPeerCapabilities: AgentProfile['peerCapabilities'];
  let hasAppliedSelection = false;
  let sourceChangeRevision = 0;
  let reconcileRevision = 0;
  let reconcileInflight: Promise<void> | undefined;
  let reconcilePending = false;
  // The host's record of which open sessions use which profile, for management guards and live status.
  let activity: ProfileActivity | undefined;
  const isTrustedAssistantSession = execution.isTrustedAssistantSession;
  const sessionRef = {
    sessionId: execution.sessionId,
    ...(host.context.workspaceId === undefined ? {} : { workspaceId: host.context.workspaceId }),
    ...(isTrustedAssistantSession === undefined ? {} : { isTrustedAssistant: isTrustedAssistantSession }),
  };
  let personTimeZone: PoPersonTimeZone | undefined;
  // Bound while the host's skill store is available; the memory namespace reads it per call.
  let skills: ProfileMemoryNamespaceOptions['skills'];
  let scripts: ProfileMemoryNamespaceOptions['scripts'];
  // Re-registers the selected profile's script folder with code mode after every applied selection.
  let syncScripts: (() => void) | undefined;
  let temporaryDirectory: string | undefined;
  const readSaved = async (name: string) =>
    temporaryDirectory === undefined ? undefined : readSavedRun(path, fs, temporaryDirectory, name, BACKGROUND_CONTEXT);
  const publishTimeZone = () => personTimeZone?.setProfile(selectedTimeZone);
  const communication = host.context.sessionCommunication;

  const runReconcilePass = async (): Promise<void> => {
    if (signal.aborted || !hasAppliedSelection || selectedProfile === undefined) return;
    const owner = state.appliedOwner;
    if (!isProvenOwnerIdentity(owner)) return;
    const activeProfile = selectedProfile;
    const myReconcileRev = ++reconcileRevision;
    const myToken = state.appliedSelectionToken;

    const outcome = await resolveOwnerProfileIdentity({
      path,
      fs: fs,
      context: withAbortSignal(signal, BACKGROUND_CONTEXT),
      configRoot: profileRoot,
      configHomeDirectory: homeDirectory,
      configEnvironment: profileEnv,
      sources: readSources(),
      scope,
      activeProfile,
      owner,
    });
    if (signal.aborted || myReconcileRev !== reconcileRevision || myToken !== state.appliedSelectionToken) return;
    if (outcome.kind !== 'resolved') return;

    const nextPresentation: ProfilePresentation = {
      profile: activeProfile,
      ...(outcome.identity.name === undefined ? {} : { name: outcome.identity.name }),
      ...(outcome.identity.icon === undefined ? {} : { icon: outcome.identity.icon }),
    };
    const prev = state.currentPresentation;
    const changed =
      prev?.profile !== nextPresentation.profile ||
      prev?.name !== nextPresentation.name ||
      prev?.icon !== nextPresentation.icon;
    state.currentPresentation = nextPresentation;
    if (!changed) return;

    if (state.started) {
      await publishSelectedIdentity(agent.context, readSources, activeProfile, state, {
        path,
        fs,
        homeDirectory,
      });
    } else {
      state.pendingIdentitySync = true;
    }
  };

  const reconcileIdentity = (): Promise<void> => {
    if (signal.aborted) return Promise.resolve();
    reconcileRevision += 1;
    if (reconcileInflight !== undefined) {
      reconcilePending = true;
      return reconcileInflight;
    }
    const loop = (async () => {
      try {
        do {
          reconcilePending = false;
          await runReconcilePass();
        } while (reconcilePending && !signal.aborted);
      } catch (error) {
        warn('Profile identity reconciliation failed.', {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        reconcileInflight = undefined;
      }
    })();
    reconcileInflight = loop;
    return loop;
  };

  let revision = 0;
  const applySelection = async (
    selection: PoHeadlessSelection,
    applied?: { readonly refresh?: readonly string[] },
  ): Promise<void> => {
    const generation = ++revision;
    const force = applied?.refresh?.includes('profile') === true;
    if (
      hasAppliedSelection &&
      !force &&
      selection.profile === selectedProfile &&
      runtime.readSelection().profileName === selectedProfile &&
      !runtime.readSelection().signal.aborted &&
      !(selection.profile === undefined && state.pendingExplicitClear)
    ) {
      flushDeferredEnvironmentRefresh();
      return;
    }

    const previousSelectedProfile = selectedProfile;
    const firstApply = !hasAppliedSelection;

    // On forced refresh of the same profile, verify owner identity BEFORE invalidating runtime or peer state.
    const stale = () => signal.aborted || generation !== revision;
    let snapshot = { files, managed };
    if (force || (!firstApply && selection.profile !== undefined)) {
      try {
        snapshot = await loadSnapshot();
      } catch (error) {
        if (stale()) return;
        runtime.invalidate();
        throw new PoHeadlessPromptAdmissionError({ cause: error });
      }
      if (stale()) return;
    }
    if (force && hasAppliedSelection && selection.profile !== undefined && selection.profile === selectedProfile) {
      const refreshCandidate = await candidateOwnerIdentity(
        path,
        snapshot.files,
        snapshot.managed,
        readSources(),
        scope,
        profileRoot,
        selection.profile,
      );
      if (stale()) return;
      if (
        state.appliedOwner !== undefined &&
        (refreshCandidate?.owner === undefined ||
          !isProvenOwnerIdentity(refreshCandidate.owner) ||
          profileOwnerKey(refreshCandidate.owner) !== profileOwnerKey(state.appliedOwner))
      ) {
        throw new ProfileRestoreError({ code: 'profile-changed' });
      }
    }

    const myToken = ++state.appliedSelectionToken;
    const selectionSourceRevision = sourceChangeRevision;
    let capturedOwner: PoAppliedProfileIdentity | undefined;
    let capturedPresentation: ProfilePresentation | undefined;
    let capturedTimeZone: string | undefined;
    let capturedPeerCapabilities: AgentProfile['peerCapabilities'];
    let capturedCatalogKey: string | undefined;

    let skippedRuntimeRefresh = false;
    try {
      // A contributed profile is briefly missing while its source reloads. Wait for it as session start does,
      // or the host keeps this failure and refuses every prompt until something selects again.
      let sources = readSources();
      if (
        selection.profile !== undefined &&
        !mergeProfiles(snapshot.files, sources).some(({ name }) => name === selection.profile)
      ) {
        await waitForSources(sources, scope, signal, PROFILE_RESOLUTION_TIMEOUT_MS, invocation);
        if (stale()) return;
        sources = readSources();
      }

      let capture: ProfileRuntimeSelectCapture | undefined;
      let capturedPlaybookHash: string | undefined;
      if (selection.profile !== undefined) {
        const candidate = await candidateOwnerIdentity(
          path,
          snapshot.files,
          snapshot.managed,
          sources,
          scope,
          profileRoot,
          selection.profile,
        );
        if (stale()) return;
        if (expectedOwnerToVerify !== undefined) {
          if (
            candidate?.owner === undefined ||
            !isProvenOwnerIdentity(candidate.owner) ||
            profileOwnerKey(candidate.owner) !== profileOwnerKey(expectedOwnerToVerify)
          ) {
            throw new ProfileRestoreError({ code: 'profile-changed' });
          }
        }
        if (candidate === undefined) {
          await communication?.setPeerProfile?.(undefined);
          runtime.invalidate();
          throw new ProfileUnavailableError({ message: `Unknown profile: ${selection.profile}` });
        }
        const winner = candidate.profile;
        capturedOwner = candidate.owner;
        capturedPresentation = {
          profile: winner.name,
          ...(winner.identity?.name === undefined ? {} : { name: winner.identity.name }),
          ...(winner.identity?.icon === undefined ? {} : { icon: winner.identity.icon }),
        };
        capturedTimeZone = winner.timezone;
        capturedPeerCapabilities = winner.peerCapabilities;
        capturedCatalogKey = JSON.stringify([profileRoot, winner.name]);

        let playbookHash: string | undefined;
        try {
          playbookHash = await computePlaybookHash(winner);
          if (stale()) return;
          playbookHashes.set(selection.profile, playbookHash);
        } catch (error) {
          if (stale()) return;
          playbookHashes.delete(selection.profile);
          warn('Could not hash profile playbook.', {
            profile: selection.profile,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        capturedPlaybookHash = playbookHash;

        const binding = winner.integration;
        const settings = selectionSettings(winner);
        const browserGrants = snapshot.managed?.profiles.find((entry) => entry.profile === winner)?.browserGrants;
        capture = {
          ...(browserGrants === undefined ? {} : { browserGrants }),
          ...(binding === undefined ? {} : { binding }),
          ...(winner.env === undefined ? {} : { env: winner.env }),
          settings,
          ...(winner.secrets === undefined ? {} : { secrets: winner.secrets }),
          ...(playbookHash === undefined ? {} : { playbookHash }),
        };
      }

      const appliedSnapshot = runtime.readAppliedBase();
      const sameOwner =
        (state.appliedOwner === undefined && capturedOwner === undefined) ||
        (state.appliedOwner !== undefined &&
          capturedOwner !== undefined &&
          isProvenOwnerIdentity(capturedOwner) &&
          profileOwnerKey(capturedOwner) === profileOwnerKey(state.appliedOwner));
      skippedRuntimeRefresh =
        force &&
        hasAppliedSelection &&
        selection.profile !== undefined &&
        selection.profile === selectedProfile &&
        expectedOwnerToVerify === undefined &&
        appliedSnapshot !== undefined &&
        appliedSnapshot.profileName === selection.profile &&
        sameOwner &&
        capture !== undefined &&
        capturedPlaybookHash !== undefined &&
        capturedTimeZone === selectedTimeZone &&
        samePresentation(state.currentPresentation, capturedPresentation) &&
        canonicalEqual(appliedPeerCapabilities, capturedPeerCapabilities) &&
        matchesAppliedCapture(engine, appliedSnapshot, runtime.readBrowserResources?.(), capture);

      if (!skippedRuntimeRefresh) {
        await communication?.setPeerProfile?.(undefined);
        if (force) runtime.invalidate();
        await runtime.select(selection.profile, {
          force,
          ...(capture === undefined ? {} : { capture }),
        });
        if (stale() || state.appliedSelectionToken !== myToken) return;
      }

      ({ files, managed } = snapshot);
      selectedProfile = selection.profile;
      selectedTimeZone = capturedTimeZone;
      appliedPeerCapabilities = capturedPeerCapabilities;
      hasAppliedSelection = true;
      expectedOwnerToVerify = undefined;
      state.appliedOwner = capturedOwner;
      notifyVaultProfile();
      state.currentPresentation = capturedPresentation;
      syncScripts?.();
      activity?.set(sessionRef, selectedProfile);
      publishTimeZone();
    } catch (error) {
      if (error instanceof ProfileRestoreError) throw error;
      if (force) {
        await communication?.setPeerProfile?.(undefined);
        runtime.invalidate();
      }
      throw new PoHeadlessPromptAdmissionError({ cause: error });
    }

    // Every applied selection leaves a marker, whoever asked for it; the first one waits for session start.
    if (state.started) {
      await publishSelectedIdentity(agent.context, readSources, selection.profile, state, {
        path,
        fs,
        homeDirectory,
      });
    }
    if (!signal.aborted && state.appliedSelectionToken === myToken && communication?.setPeerProfile !== undefined) {
      if (selection.profile === undefined) {
        const shouldPersistClear =
          previousSelectedProfile !== undefined ||
          (firstApply && handoff?.intent.kind === 'none') ||
          state.pendingExplicitClear;
        state.pendingExplicitClear = false;
        if (shouldPersistClear) {
          await communication.setPeerProfile(undefined, { persistClear: true });
        }
      } else {
        state.pendingExplicitClear = false;
        await communication.setPeerProfile({
          catalogKey: capturedCatalogKey!,
          label: capturedPresentation?.name ?? selection.profile,
          ...(capturedOwner === undefined ? {} : { identity: capturedOwner }),
          capabilities: capturedPeerCapabilities ?? [],
        });
      }
    }
    if (!signal.aborted && sourceChangeRevision !== selectionSourceRevision) {
      void reconcileIdentity();
    }
    flushDeferredEnvironmentRefresh();
  };
  const unsubscribe = agent.subscribeSelection((selection, applied) => applySelection(selection, applied));
  type SessionEnvironmentBindingKey = { readonly profileId: string; readonly generation: number };
  const sameEnvironmentBinding = (
    left: SessionEnvironmentBindingKey | undefined,
    right: SessionEnvironmentBindingKey | undefined,
  ): boolean =>
    left !== undefined &&
    right !== undefined &&
    left.profileId === right.profileId &&
    left.generation === right.generation;
  let sessionEnvironmentBinding: { provider: ProfileSessionEnvironmentReader; active: boolean } | undefined;
  let lastAppliedEnvironmentKey: SessionEnvironmentBindingKey | undefined;
  let environmentReadSeq = 0;
  let environmentReadInflight: Promise<void> | undefined;
  let environmentReadPending = false;
  let environmentRebuildInflight: Promise<void> | undefined;
  let environmentRebuildPending = false;
  let environmentSawNotificationBeforeFirstCommit = false;
  let environmentHasBeenBound = false;
  let environmentProviderReplaced = false;
  let environmentRefreshDeferred = false;
  let environmentDispatchWaitController: AbortController | undefined;
  let environmentDispatchWaitInflight: Promise<void> | undefined;
  const cancelDeferredEnvironmentWait = (): void => {
    environmentDispatchWaitController?.abort();
    environmentDispatchWaitController = undefined;
    environmentDispatchWaitInflight = undefined;
  };
  const scheduleDeferredEnvironmentRefresh = (): void => {
    if (
      signal.aborted ||
      !environmentRefreshDeferred ||
      !sessionEnvironmentBinding?.active ||
      environmentDispatchWaitInflight !== undefined
    ) {
      return;
    }
    const waitForDispatchReady = agent.awaitDispatchReady?.bind(agent);
    if (waitForDispatchReady === undefined) return;
    const waitController = new AbortController();
    const onRootAbort = () => waitController.abort(signal.reason);
    if (signal.aborted) return;
    signal.addEventListener('abort', onRootAbort, { once: true });
    environmentDispatchWaitController = waitController;
    const binding = sessionEnvironmentBinding;
    const waitPromise = invocation
      .runExit(
        Effect.tryPromise({
          try: (waitSignal) => waitForDispatchReady({ signal: waitSignal }),
          catch: (cause) => new ProfileUnavailableError({ message: 'Profile dispatch readiness wait failed.', cause }),
        }),
        { signal: waitController.signal },
      )
      .then((exit) => {
        if (
          waitController.signal.aborted ||
          signal.aborted ||
          !binding.active ||
          sessionEnvironmentBinding !== binding ||
          !environmentRefreshDeferred
        ) {
          return;
        }
        if (exit._tag === 'Success') {
          environmentRefreshDeferred = false;
          void refreshSessionEnvironment(binding, 'deferred');
        }
      })
      .finally(() => {
        signal.removeEventListener('abort', onRootAbort);
        if (environmentDispatchWaitController === waitController) {
          environmentDispatchWaitController = undefined;
          environmentDispatchWaitInflight = undefined;
        }
      });
    environmentDispatchWaitInflight = waitPromise;
  };
  const flushDeferredEnvironmentRefresh = (): void => {
    if (
      !signal.aborted &&
      environmentRefreshDeferred &&
      sessionEnvironmentBinding?.active &&
      agent.inspectCapabilities().ready
    ) {
      cancelDeferredEnvironmentWait();
      environmentRefreshDeferred = false;
      void refreshSessionEnvironment(sessionEnvironmentBinding, 'deferred');
    }
  };
  const scheduleEnvironmentRebuild = (): void => {
    if (signal.aborted || !hasAppliedSelection || selectedProfile === undefined) return;
    if (environmentRebuildInflight !== undefined) {
      environmentRebuildPending = true;
      return;
    }
    const loop = (async () => {
      try {
        do {
          environmentRebuildPending = false;
          if (signal.aborted || !hasAppliedSelection || selectedProfile === undefined) return;
          if (!sessionEnvironmentBinding?.active) return;
          await applySelection(agent.context.selection, { refresh: ['profile'] });
        } while (environmentRebuildPending && !signal.aborted);
      } catch (error) {
        if (!signal.aborted && sessionEnvironmentBinding?.active) {
          warn('Profile environment rebuild failed.', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        environmentRebuildInflight = undefined;
      }
    })();
    environmentRebuildInflight = loop;
  };
  const refreshSessionEnvironment = (
    binding: { provider: ProfileSessionEnvironmentReader; active: boolean },
    reason: 'initial' | 'notification' | 'replacement' | 'deferred',
  ): Promise<void> => {
    if (signal.aborted || !binding.active || sessionEnvironmentBinding !== binding) {
      return Promise.resolve();
    }
    environmentReadSeq += 1;
    if (reason === 'notification' && lastAppliedEnvironmentKey === undefined) {
      environmentSawNotificationBeforeFirstCommit = true;
    }
    if (!agent.inspectCapabilities().ready) {
      environmentRefreshDeferred = true;
      scheduleDeferredEnvironmentRefresh();
      return Promise.resolve();
    }
    cancelDeferredEnvironmentWait();
    environmentRefreshDeferred = false;
    if (environmentReadInflight !== undefined) {
      environmentReadPending = true;
      return environmentReadInflight;
    }
    const loop = (async () => {
      try {
        do {
          environmentReadPending = false;
          const activeBinding: { provider: ProfileSessionEnvironmentReader; active: boolean } | undefined =
            sessionEnvironmentBinding;
          if (signal.aborted || !activeBinding?.active) return;
          if (!agent.inspectCapabilities().ready) {
            environmentRefreshDeferred = true;
            scheduleDeferredEnvironmentRefresh();
            return;
          }
          const mySeq = environmentReadSeq;
          const effective = await activeBinding.provider.current(signal);
          if (signal.aborted || !activeBinding.active || sessionEnvironmentBinding !== activeBinding) return;
          if (mySeq !== environmentReadSeq) {
            environmentReadPending = true;
            continue;
          }
          const nextKey: SessionEnvironmentBindingKey = {
            profileId: effective.profile.id,
            generation: effective.generation,
          };
          const previousKey = lastAppliedEnvironmentKey;
          const isInitialRead =
            previousKey === undefined && !environmentSawNotificationBeforeFirstCommit && !environmentProviderReplaced;
          if (isInitialRead) {
            lastAppliedEnvironmentKey = nextKey;
            continue;
          }
          if (sameEnvironmentBinding(previousKey, nextKey) && !environmentProviderReplaced) {
            continue;
          }
          lastAppliedEnvironmentKey = nextKey;
          environmentSawNotificationBeforeFirstCommit = false;
          environmentProviderReplaced = false;
          runtime.invalidate();
          scheduleEnvironmentRebuild();
        } while (environmentReadPending && !signal.aborted);
      } catch (error) {
        if (!signal.aborted && sessionEnvironmentBinding?.active) {
          if (!agent.inspectCapabilities().ready) {
            environmentRefreshDeferred = true;
            scheduleDeferredEnvironmentRefresh();
            return;
          }
          warn('Profile session environment refresh failed.', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        environmentReadInflight = undefined;
      }
    })();
    environmentReadInflight = loop;
    return loop;
  };
  const stops: (() => void | Promise<void>)[] = [];
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      stopped.abort();
      await runCleanups(
        [
          // A retired host can reject the peer update. Keep it in the cleanup chain:
          // abort listeners throw outside Effect and can skip local invalidation.
          () => runtime.invalidate(),
          () => communication?.setPeerProfile?.(undefined),
          ...stops.reverse(),
          unregisterResolver,
          unsubscribe,
          () => runtime.dispose(),
        ],
        'Profile cleanup failed.',
      );
    }),
  );
  const releaseWorkflowIdentity = yield* Effect.promise(() =>
    bindPoWorkflowIdentity({
      path,
      scope: serverScope,
      identityProvider: managed?.identityProvider,
      fs,
      repoRoot: profileRoot,
      homeDirectory,
      environment: profileEnv,
      workspaceId: () => host.context.workspaceId ?? profileRoot,
      providerChecks: () => serverScope.resolve(PROFILE_PROVIDER_CHECK_CONTRACT),
      signal,
    }),
  );
  if (releaseWorkflowIdentity !== undefined) stops.push(releaseWorkflowIdentity);
  // Publication is advisory for the vault: without it no profile layer is read. Release on stop.
  const vaultProfileRelease = serverScope
    .provide(PROFILE_VAULT_SESSION_PROFILE_CONTRACT, vaultProfile)
    .catch((error: unknown) => {
      warn('Could not publish the vault profile.', error);
      return undefined;
    });
  stops.push(async () => {
    vaultProfileListeners.clear();
    await (
      await vaultProfileRelease
    )?.();
  });
  stops.push(
    serverScope.follow(PROFILE_ENVIRONMENT_CONTRACT, (provider) => {
      const binding = { provider, active: true };
      environmentBinding = binding;
      return () => {
        binding.active = false;
        if (environmentBinding === binding) environmentBinding = undefined;
      };
    }),
  );
  stops.push(
    serverScope.follow(PROFILE_SESSION_ENVIRONMENT_CONTRACT, (provider) => {
      const binding = { provider, active: true };
      const isReplacement = environmentHasBeenBound;
      environmentHasBeenBound = true;
      sessionEnvironmentBinding = binding;
      if (isReplacement) {
        environmentProviderReplaced = true;
        runtime.invalidate();
      }
      // Subscribe before the initial authoritative current() read so no notification is missed.
      const unsubscribeEnvironment = provider.subscribe(() => {
        void refreshSessionEnvironment(binding, 'notification');
      });
      void refreshSessionEnvironment(binding, isReplacement ? 'replacement' : 'initial');
      return () => {
        binding.active = false;
        unsubscribeEnvironment();
        if (sessionEnvironmentBinding === binding) {
          sessionEnvironmentBinding = undefined;
          lastAppliedEnvironmentKey = undefined;
          environmentRefreshDeferred = false;
          cancelDeferredEnvironmentWait();
          environmentSawNotificationBeforeFirstCommit = false;
          runtime.invalidate();
        }
      };
    }),
  );
  stops.push(
    serverScope.follow(PROFILE_SOURCES_CONTRACT, () => {
      const sources = readSources();
      const changed = () => {
        sourceChangeRevision += 1;
        runtime.invalidateSources();
      };
      changed();
      const stop = sources?.onChange?.(() => {
        changed();
        void reconcileIdentity();
      });
      void reconcileIdentity();
      return () => {
        changed();
        stop?.();
      };
    }),
  );
  stops.push(
    serverScope.follow(PO_PERSON_TIME_ZONE_CONTRACT, (bound) => {
      personTimeZone = bound;
      publishTimeZone();
      return () => {
        if (personTimeZone === bound) personTimeZone = undefined;
      };
    }),
  );
  const attachActivity = (bound: ProfileActivity) => {
    activity = bound;
    bound.set(sessionRef, selectedProfile);
    return () => {
      bound.remove(execution.sessionId);
      if (activity === bound) activity = undefined;
    };
  };
  stops.push(
    serverScope.followDeferredDestructive
      ? serverScope.followDeferredDestructive(PROFILE_ACTIVITY_CONTRACT, attachActivity)
      : serverScope.follow(PROFILE_ACTIVITY_CONTRACT, attachActivity),
  );
  // Other packages read the decision from the session scope; a launcher that made it already put it there.
  if (handoff === undefined) {
    let releaseOutcome: (() => Promise<void>) | undefined;
    let outcomeQueue = Promise.resolve();
    publishOutcome = (outcome) => {
      outcomeQueue = outcomeQueue
        .then(async () => {
          if (signal.aborted) return;
          const previous = releaseOutcome;
          releaseOutcome = await serverScope.provide(PROFILE_INITIAL_OUTCOME_CONTRACT, outcome);
          await previous?.();
        })
        .catch((error: unknown) => {
          // Publication is advisory: readers fall back to no outcome, so a failed bind is logged, not thrown.
          warn('Could not publish the initial profile outcome.', error);
        });
    };
    stops.push(async () => {
      await outcomeQueue;
      await releaseOutcome?.();
    });
  }
  stops.push(
    serverScope.follow(PROFILE_SKILL_STORE_CONTRACT, (store) => {
      const publisher = publishProfileSkills({
        invocation,
        agent,
        store,
        log: (message, error) => warn(message, error),
      });
      const bound = {
        store,
        taken: () => {
          const snapshot = agent.inspectCapabilities();
          return snapshot.ready ? takenSkillNames(snapshot, publisher.published()) : undefined;
        },
        settle: publisher.settle,
      };
      skills = bound;
      return () => {
        if (skills === bound) skills = undefined;
        publisher.dispose();
      };
    }),
  );
  stops.push(
    serverScope.follow(PO_SESSION_FILES_CONTRACT, (files) => {
      temporaryDirectory = files.temporaryDirectory;
      return () => {
        temporaryDirectory = undefined;
      };
    }),
  );
  stops.push(
    serverScope.follow(PO_CODEMODE_CONTRACT, (codemode) =>
      serverScope.follow(PROFILE_SCRIPT_STORE_CONTRACT, (store) => {
        // The storage boundary stays in place across profile changes; only the importable folders change.
        let boundary: ReturnType<typeof registerProfileScripts>;
        let registrations: { dispose(): void }[] = [];
        let stripped = true;
        const withdraw = () => {
          stripped = true;
          const remaining: typeof registrations = [];
          const errors: unknown[] = [];
          for (const registration of registrations) {
            try {
              registration.dispose();
            } catch (error) {
              remaining.push(registration);
              errors.push(error);
            }
          }
          registrations = remaining;
          if (errors.length) throw new AggregateError(errors, 'Profile script withdrawal failed.');
        };
        const sync = () => {
          withdraw();
          try {
            boundary ??= registerProfileScripts(codemode, PROFILE_MEMORY_NAMESPACE_SOURCE, store.directory, true);
            if (!boundary || selectedProfile === undefined) return;
            // Pending first, so this session's copy wins over a permanent script of the same name.
            for (const folder of [
              store.folder({ profile: selectedProfile, session: execution.sessionId }),
              store.folder({ profile: selectedProfile }),
            ]) {
              const registration = registerProfileScripts(codemode, PROFILE_MEMORY_NAMESPACE_SOURCE, folder);
              if (!registration) {
                // An older code mode would show these to remote callers: none of them stays registered.
                stripped = true;
                withdraw();
                return;
              }
              registrations.push(registration);
            }
            stripped = false;
          } catch (error) {
            withdraw();
            warn('Profile scripts were not registered.', error);
          }
        };
        const bound = { store, importable: () => !stripped, readSaved };
        scripts = bound;
        syncScripts = sync;
        sync();
        return () => {
          if (syncScripts === sync) syncScripts = undefined;
          if (scripts === bound) scripts = undefined;
          withdraw();
          boundary?.dispose();
        };
      }),
    ),
  );
  if (profileMemoryEnabled(serverScope))
    stops.push(
      serverScope.follow(PO_CODEMODE_CONTRACT, (codemode) =>
        serverScope.follow(PROFILE_MEMORY_STORE_CONTRACT, (store) => {
          const registration = codemode.register(
            PROFILE_MEMORY_NAMESPACE_SOURCE,
            createProfileMemoryNamespace({
              store,
              runtime,
              isTrustedPerson: async (id) => {
                const people = serverScope.resolve(PERSON_PROFILE_CONTRACT);
                if (!people) return false;
                if ((await people.read(host.context.startedBy)).id === id) return true;
                for await (const participant of participantIds(execution.session, host.context.sessionId)) {
                  if (participant === id) return true;
                }
                return false;
              },
              sessionId: execution.sessionId,
              get skills() {
                return skills;
              },
              get scripts() {
                return scripts;
              },
              assertAvailable: () => {
                if (signal.aborted)
                  throw new ProfileUnavailableError({ message: 'Profile memory session is unavailable.' });
              },
            }),
          );
          return () => registration.dispose();
        }),
      ),
    );
  // The language itself is looked up per call, so a rebound language or locale is used at once.
  const translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    serverScope
      .resolve(PO_LANG_CONTRACT)
      ?.t(serverScope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ?? formatMessage(fallback, vars);
  state.translate = translate;
  stops.push(() => {
    if (state.translate === translate) state.translate = undefined;
  });
  // Share the host queue and owner approvals, not the Help-only administration surface.
  stops.push(
    serverScope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const options = {
        sessionId: execution.sessionId,
        agent,
        admin: () => serverScope.resolve(PROFILE_ADMIN_CONTRACT),
        workspaceInput: async (request: AbortSignal) => {
          const sources = readSources();
          const snapshot = await loadSnapshot();
          if (!snapshot.managed)
            throw new ProfileUnavailableError({ message: 'Profile configuration is unavailable.' });
          return {
            repositoryRoutineRoot: profileRoot,
            workspaceId: host.context.workspaceId,
            path,
            fs,
            context: BACKGROUND_CONTEXT,
            managed: snapshot.managed,
            sources,
            scope,
            invocation,
            signal: AbortSignal.any([signal, request]),
          };
        },
        translate,
      };
      const stopAdmin = registerProfileAdmin(options, (namespace) =>
        codemode.register(PROFILE_MEMORY_NAMESPACE_SOURCE, namespace),
      );
      const objectives = codemode.register(
        PROFILE_MEMORY_NAMESPACE_SOURCE,
        createProfileObjectivesNamespace(options, () =>
          runtime.readSelection().signal.aborted ? undefined : selectedProfile,
        ),
      );
      return () => {
        objectives.dispose();
        stopAdmin();
      };
    }),
  );
  let readinessGateDispose: (() => void) | undefined;
  let readinessGateLifecycle: PoSessionLifecycle | undefined;
  const replaceReadinessGate = (next: (() => void) | undefined): void => {
    const previous = readinessGateDispose;
    readinessGateDispose = next;
    readinessGateLifecycle = next === undefined ? undefined : serverScope.resolve(PO_SESSION_LIFECYCLE_CONTRACT);
    previous?.();
  };
  stops.push(() => replaceReadinessGate(undefined));
  stops.push(
    serverScope.follow(PO_SESSION_LIFECYCLE_CONTRACT, (lifecycle) => {
      const outcome = readInitialProfileOutcome(serverScope);
      if (!outcome?.required) return undefined;
      if (readinessGateDispose !== undefined && readinessGateLifecycle === lifecycle) return undefined;
      replaceReadinessGate(undefined);
      const dispose = lifecycle.registerGate('po/profile-readiness', async (gateSignal) => {
        await assertRequiredProfileReady(
          runtime,
          outcome.resolvedProfile,
          agent.context.selection.profile,
          gateSignal,
          invocation,
        );
      });
      readinessGateDispose = dispose;
      readinessGateLifecycle = lifecycle;
      return () => {
        if (readinessGateLifecycle === lifecycle || readinessGateDispose === dispose) {
          replaceReadinessGate(undefined);
        }
        dispose();
      };
    }),
  );
  stops.push(
    serverScope.follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
      const registration = intelligence.register(
        createProfileIntelligenceContributor({
          readApplied: () => (signal.aborted ? undefined : runtime.readApplied?.()),
          verifyTenancy: verifySessionTenancy,
        }),
      );
      return () => {
        registration.dispose();
      };
    }),
  );
  // Named, so the declaration emit refers to ProfileSessionRoot instead of inlining AbortSignal.
  const value: ProfileSessionRoot = {
    engine,
    path,
    invocation,
    agent,
    host,
    scope: serverScope,
    fs,
    hostHomeDirectory: host.context.homeDirectory,
    profileScope: scope,
    state,
    runtime,
    signal,
    sources: readSources,
    replaceReadinessGate,
  };
  serverScope.answer(
    operationalQuery('po-profile'),
    profileSource({
      authority: () =>
        signal.aborted ? undefined : serverScope.resolve(PO_INTELLIGENCE_AUTHORITY_CONTRACT)?.resolve(),
      read: () => runtime.readApplied(),
      configured: async (snapshot, authority) => {
        if (
          !snapshot.profileName ||
          authority.sessionId !== execution.sessionId ||
          authority.workspaceId !== host.context.workspaceId
        )
          return undefined;
        const tenancy = await verifySessionTenancy(snapshot, { authority, now: new Date().toISOString(), signal });
        if (!tenancy) return undefined;
        if (tenancy.scope === 'org-seat') return tenancy.routines ?? [];
        const owner = state.appliedOwner;
        if (!isProvenOwnerIdentity(owner)) return undefined;
        const catalog = await loadSnapshot();
        const candidate = await candidateOwnerIdentity(
          path,
          catalog.files,
          catalog.managed,
          readSources(),
          scope,
          profileRoot,
          snapshot.profileName,
        );
        if (
          !candidate?.owner ||
          !isProvenOwnerIdentity(candidate.owner) ||
          profileOwnerKey(candidate.owner) !== profileOwnerKey(owner)
        )
          return undefined;
        return candidate.profile.routines ?? [];
      },
    }),
  );
  return value;
});
