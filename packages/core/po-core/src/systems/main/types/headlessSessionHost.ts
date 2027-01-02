import type { PoFeatureAuthSource } from '@agimon-ai/po-provider';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { Semaphore } from 'effect';

import type { PoHeadlessRefreshAxis, PoHeadlessSelection } from '../../../exports/headless';
import type {
  PoSessionContext,
  PoHubSessionService,
  PoHubSessionExecutionState,
  PoSessionWorkflowStep,
} from '../../../exports/hubChannel';
import type { LoadedMcpPlugin } from '../../../exports/mcpFacet';
import type { PoNativeComposition, PoSessionStarter, PoWebComposition } from '../../../exports/packageApi';
import type { PoServerProviderOverride } from '../../../exports/serverPlugin';
import type { PoServerBundleEntry } from '../../../exports/serverPlugin';
import type { PoCodemodeEffect } from '../../../schemas/codemode';
import type { PoNotificationRequest } from '../../../schemas/notification';
import type { HeadlessPiExtensionsInput, PiExtensionHost } from '../../../schemas/piExtensionSupport';
import type { PoModelSettings, PoPlatform } from '../../../schemas/platform';
import type { ThinkingLevel } from '../../../schemas/sessionProtocol';
import type { CodexBackendService } from '../../../schemas/sharedModels';
import type { PoWorkflowContextService } from '../../../schemas/workflow';
import type { PoServerScope } from '../../../server/serverScope';
import type { ContextProjectionInput } from '../../../services/contextProjection';
import type { PoModelRuntime } from '../../../services/nodeModelDependencies/type';

export type { HeadlessPiExtensionsInput } from '../../../schemas/piExtensionSupport';
export type { PoModelRuntime } from '../../../services/nodeModelDependencies/type';
import type { ServerTelemetry } from '../../../services/serverTelemetry';
import type { AgentSessionForward } from '../../../types/server/agentSessionForward';
import type { DirectHarnessRuntime, DirectHarnessRuntimeOptions } from '../../../types/server/directHarnessRuntime';
import type { SessionToolSurface } from '../../../types/server/sessionToolSurface';
import type {
  HeadlessChildSessionServiceOptions,
  HeadlessChildSessionServiceProvider,
} from '../../child/adapters/headlessChildSessionService';
import type { PoChildThread } from '../../child/types/childSession';
import type { HeadlessHost } from '../adapters/headlessHost';
import type { HeadlessHostOptions } from './headlessHost';
import type { HeadlessSessionCloseOptions } from './headlessSessionManager';

/** The model and system prompt a session launches with. */
export interface HeadlessSessionLaunch {
  readonly provider?: string;
  /** A model id, or `provider/id` when `provider` is absent. */
  readonly model?: string;
  readonly thinking?: ThinkingLevel;
  /** Replaces the default system prompt. */
  readonly systemPrompt?: string;
  /** Appended after the system prompt, in order. */
  readonly appendSystemPrompt?: readonly string[];
}

export type HeadlessModelSelection = Pick<HeadlessSessionLaunch, 'provider' | 'model' | 'thinking'>;

/** Models, settings and Pi resources for one session, resolved before the harness starts. */
export interface HeadlessModelDependencies {
  /** Pi agent directory: the place setup errors point at. */
  readonly agentDir: string;
  readonly modelRuntime: PoModelRuntime;
  /** Shared registries detach once, before the first session-local provider route is written. */
  readonly detachProviders?: () => Promise<HeadlessModelDependencies>;
  /** Host-side Po feature auth source; present on Native Node, absent on Contained and Edge. */
  readonly featureAuth?: PoFeatureAuthSource;
  /** Optional owner-executed backend for sessions without feature credential access. */
  readonly codexBackend?: CodexBackendService;
  /** AGENTS.md and friends, in load order. */
  readonly projectContextFiles: readonly { readonly path: string; readonly content: string }[];
  /** Reads the same files again; absent on hosts that cannot, which keep the launch copy. */
  readonly reloadProjectContextFiles?: () => HeadlessModelDependencies['projectContextFiles'];
  /** Picks the launch model from the selection and settings; runs after provider overrides. */
  resolveModel(selection: HeadlessModelSelection): Promise<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
  readonly bindProviderSession?: DirectHarnessRuntimeOptions['bindProviderSession'];
  readonly providerLifecycle?: DirectHarnessRuntimeOptions['providerLifecycle'];
  /** Builds the session's Pi extension host; absent when no Pi extensions loaded. */
  readonly piExtensions?: (input: HeadlessPiExtensionsInput) => PiExtensionHost;
}
export interface HeadlessSessionHostOptions {
  readonly resourceIssues?: import('@agimon-ai/po-di/readiness').DiResourceIssues;
  /** Cancels startup admission and fences recovery before the session is registered. */
  startupSignal?: AbortSignal;
  /** Recheck the saved placement and publication generation before releasing execution. */
  assertStartupCurrent?: () => void;
  resolveOpeningHumanIdentity?: DirectHarnessRuntimeOptions['resolveHumanIdentity'];
  /** Runs the hub's startup gates before recovery or resumed work. */
  admitStartup?: () => Promise<void>;
  /** Wait for server package publication and fence read-only switch preparation against reloads. */
  readonly switchPublication?: {
    prepare<A>(signal: AbortSignal, run: (checkPublication: () => void) => Promise<A>): Promise<A>;
  };
  /** Supplies the session-only plugin service before native packages install. */
  bindSessionLifecycle?: (scope: PoServerScope) => void | Promise<void>;
  cwd: string;
  /** Host capabilities for the session's tools and storage, supplied by the launching entry. */
  platform: PoPlatform;
  repoRoot: string;
  /** Profile/config root (workspace root on member checkouts); falls back to repoRoot when absent. */
  readonly configRoot?: string;
  /** Admitted host/session home directory captured before profile environment overrides. */
  readonly configHomeDirectory?: string;
  /** Allowlisted pre-profile environment locator (`PO_HOME` only); never carries stripped parent variables. */
  readonly configEnvironment?: Readonly<{ readonly PO_HOME?: string; readonly PO_ENVIRONMENT?: string }>;
  sessionId: string;
  /** Reopen this stored session only; never create it. */
  resume?: boolean;
  workspaceId?: string;
  /** Parent workspace location used for grouping, not for session execution. */
  groupingRoot?: string;
  webComposition?: PoWebComposition;
  nativeComposition?: PoNativeComposition;
  sessionName: string;
  /** Creation-only Fast snapshot. Restored session state takes precedence. */
  initialFastMode?: boolean;
  /** Creation-only agent lock. Restored session state takes precedence. */
  initialAgentLocked?: boolean;
  parentSessionId?: string;
  /** Set only by the host of a dedicated remote child session. */
  readonly childRun?: Readonly<{ parentSessionId: string; runId: string; agent: string }>;
  sessionProvenance?: string;
  /** The run and job a workflow step session works on; a display fact for session lists. */
  readonly workflowStep?: PoSessionWorkflowStep;
  /** Trusted spawner presence, retained across resume. Absent means interactive. */
  interaction?: 'interactive' | 'unattended';
  /** Who started the session, as the host recorded it; read-only to packages through their API context. */
  startedBy?: PoSessionStarter;
  /** Creation-only in-process capability, published before packages mount. Never journaled. */
  readonly workflowContext?: PoWorkflowContextService;
  launch?: HeadlessSessionLaunch;
  environment: Readonly<Record<string, string | undefined>>;
  /** Session artifact directory admitted by the host, or the package default when absent. */
  readonly artifactDirectory?: string;
  selection: PoHeadlessSelection;
  selectionOverrides?: readonly ('preset' | 'domains' | 'profile')[];
  /** Profile intent admitted by the launcher, retained when the requested profile is unavailable. */
  requestedProfile?: string | null;
  /** Cloud disables permanent handoff even for sessions without a profile. */
  allowProfileHandoff?: boolean;
  /** Host-owned per-request instructions, never used as a fallback selection or committed to model history. */
  operationModelPrompt?: DirectHarnessRuntimeOptions['operationModelPrompt'];
  /** The only tools the agent may see or call, whatever the selection and packages contribute. */
  allowedTools?: readonly string[];
  /** An isolated child runs its own packages with the parent's bounded operation grant. */
  readonly childCodeMode?: {
    readonly operations: readonly string[];
    readonly allows: (name: string) => Promise<boolean>;
    /** Declarative portable namespaces or dotted members (`ns` / `ns.member`) the parent offered. Defaults to none. */
    readonly members?: readonly string[];
    /** Effects the parent granted for declarative members. Absent means read members only. */
    readonly effects?: readonly PoCodemodeEffect[];
    /** Live parent re-check for one declarative member right before it runs. */
    readonly allowsMember?: (fullName: string) => Promise<boolean>;
  };
  /** Trusted launch requirement. Never grants either tool. */
  readonly requireCodeMode?: boolean;
  inheritedSelection?: () => Partial<PoHeadlessSelection> | Promise<Partial<PoHeadlessSelection>>;
  candidates: readonly PoServerBundleEntry[];
  /** Session-scoped security requirements, checked before selection and interrupted-run recovery. */
  requiredServerPackages?: () => Promise<readonly string[]>;
  /** Pure, selected native package overrides, applied to this session's private registry. */
  providerOverrides?: (selection: PoHeadlessSelection) => readonly PoServerProviderOverride[];
  /** Registers consumer providers after extension preload and provider overrides, before model resolution. Failures are advisory. */
  registerModelProviders?(runtime: PoModelRuntime): Promise<void>;
  /** The host's Po-owned default model, thinking level and provider packages, read once at launch. */
  modelSettings?: PoModelSettings;
  /** Explicit remote-only plugins loaded from the admitted MCP bundle. */
  mcpPlugins?: readonly LoadedMcpPlugin[];
  resolveSelection?: HeadlessHostOptions['resolveSelection'];
  extensionLayers?: HeadlessHostOptions['extensionLayers'];
  expectedServiceProviders?: HeadlessHostOptions['expectedServiceProviders'];
  extensionSource?: HeadlessHostOptions['extensionSource'];
  publishSelectionStatus?: (
    setStatus: (source: string, text: string | undefined) => void,
    selection: PoHeadlessSelection,
  ) => void;
  contextGroups?: (scope: PoServerScope, selection: PoHeadlessSelection) => ContextProjectionInput['groups'];
  onNotice?: (message: string) => void;
  /** Replaces the default disposal when a package asks the session to shut down; the host owns the outcome. */
  requestShutdown?: () => void;
  telemetry?: Pick<ServerTelemetry, 'recordError'> & Partial<Pick<ServerTelemetry, 'recordEvent'>>;
  /** Load native extensions from the host's provider packages. Defaults to enabled. */
  piExtensions?: boolean;
  /** Resolves models, settings and Pi resources. Defaults to the Node implementation over Po's agent directory. */
  modelDependencies?: (options: HeadlessSessionHostOptions) => Promise<HeadlessModelDependencies>;
  /** Builds the session's child-session service. Defaults to in-process lanes of the session's own Harness. */
  childSessions?: (options: HeadlessChildSessionServiceOptions) => HeadlessChildSessionServiceProvider;
  /** Host-wide semaphore capping simultaneous child turns across sessions (defaults to 20). */
  childTurnSemaphore?: Semaphore.Semaphore;
}

export type { AgentSessionForward } from '../../../types/server/agentSessionForward';

export interface HeadlessSessionHost {
  readonly allowProfileHandoff?: boolean;
  readonly runtime: DirectHarnessRuntime;
  /**
   * Set for a mirror of a session another host runs (a sandbox container): the protocol forwards `po.session` to
   * it instead of projecting `runtime`, which is then only a stand-in for the hub.
   */
  readonly agentSession?: AgentSessionForward;
  submitScoped?(
    current: () => boolean,
    ...args: Parameters<NonNullable<PoHubSessionService['submitScoped']>>
  ): Promise<false | { settled: Promise<void> }>;
  readExecutionState?(): Promise<PoHubSessionExecutionState>;
  /** The newest saved message entries, newest first. */
  readMessages?(limit: number): Promise<readonly Record<string, unknown>[]>;
  /** Calls action synchronously after authoritative idle and admission checks, or leaves the host live. */
  runIfIdle?(action: () => void): Promise<boolean>;
  /** Built once from the host options; absent only for a host that was given no workspace. */
  readonly sessionContext?: PoSessionContext;
  readonly host: HeadlessHost | undefined;
  readonly toolSurface: SessionToolSurface;
  readonly mcpSurface: SessionToolSurface;
  /** Fence a failed mount and drain plugin-facing work without closing its manager. */
  readonly quiesce?: () => Promise<void>;
  /** Publishes the session's own services into its scope root, before any package installs there. */
  readonly preparePackages: (scope: PoServerScope) => Promise<void>;
  /** Internal opening capability. This is never exposed as a live session. */
  readonly prepareAdmission?: (current: () => boolean) => Promise<
    | {
        submit(
          text: string,
          actor: NonNullable<Parameters<DirectHarnessRuntime['submitPrompt']>[4]>,
          request: Pick<
            NonNullable<Parameters<DirectHarnessRuntime['submitPrompt']>[8]>,
            'actorKey' | 'clientRequestId'
          > & { permitted: () => boolean; executionPermitted: () => boolean },
        ): ReturnType<DirectHarnessRuntime['submitPrompt']>;
        lookup: NonNullable<DirectHarnessRuntime['lookupPromptReceipt']>;
      }
    | undefined
  >;
  readonly installInventory?: (
    candidates: readonly PoServerBundleEntry[],
    plugins: readonly LoadedMcpPlugin[],
  ) => Promise<void>;
  /** Starts the session once its packages are installed; `installedPackages` names them. */
  readonly activatePackages: (installedPackages: readonly string[]) => Promise<void>;
  /** Gates selection on a reloaded package list once its packages are reconciled, then reapplies it. */
  reloadPackages?(
    candidates: readonly PoServerBundleEntry[],
    installedPackages: readonly string[],
    replacement?: {
      mcpPlugins: readonly LoadedMcpPlugin[];
      refresh?: readonly PoHeadlessRefreshAxis[];
      inherited?: Partial<PoHeadlessSelection>;
    },
  ): Promise<void>;
  /** Re-applies the current selection's axes from config edited on disk, keeping their names. */
  refreshSelection?(axes: readonly PoHeadlessRefreshAxis[]): Promise<void>;
  /** Re-reads AGENTS.md and friends, and ASSISTANTS.md, for the next prompt; a workflow step keeps its own instructions. */
  refreshProjectContext?(): Promise<void>;
  readonly canDispatch: () => boolean;
  /** A child run of this session, for a thread view. */
  childThread?(runId: string): PoChildThread | undefined;
  /** Calls `ready` once when that child run's thread may resolve; undefined when this host cannot say. */
  watchChildThread?(runId: string, ready: () => void): (() => void) | undefined;
  /** Request-local delivery metadata, never serialized into journal entries or client frames. */
  takeNotificationLocalization?(ref: NonNullable<PoNotificationRequest['ref']>): PoNotificationRequest['localization'];
  onPresentationFrame(listener: (frame: Record<string, unknown>) => void): () => void;
  /** Replays the latest selection, then reports each applied change. Optional so lightweight hosts can omit it. */
  onSelection?(listener: (selection: PoHeadlessSelection) => void): () => void;
  /** Jobs still running, excluding services and terminal handoffs. Times are first observed epoch milliseconds. */
  readonly backgroundJobs?: readonly { name: string; since: number }[];
  /** Replays session-owned background work, including job changes; null means ownership is unknown. */
  onBackgroundWork?(listener: (active: boolean | null) => void): () => void;
  respondToExtensionUi(frame: Record<string, unknown>): boolean;
  /** Records the zone of the device the person last wrote from. Optional so mirrors and stand-ins can omit it. */
  setDeviceTimeZone?(timeZone: string): void;
  /** Records the language the person reads Po in on the device they last wrote from. Optional like the zone. */
  setDeviceLocale?(locale: string): void;
  /** Records the colour scheme of the device the person last wrote from, for rendering tools. Optional like the zone. */
  setDeviceColorScheme?(scheme: 'light' | 'dark'): void;
  /** Human notices use this session's admitted language. This callback is never sent over the wire. */
  translate?: (key: string, fallback: string) => string;
  dispose(options?: HeadlessSessionCloseOptions): Promise<void>;
}
