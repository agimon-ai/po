import type { loadTokenCounter } from '@agimon-ai/po-agent/tokenCount';
import type { Message } from '@earendil-works/pi-ai';

import type {
  PoHeadlessExecutionContext,
  PoHeadlessPromptSnapshot,
  PoHeadlessSelection,
} from '../../../exports/headless';
import type { PoSessionContext } from '../../../exports/hubChannel';
import type { PoMcpSkill, PoMcpUiResource } from '../../../exports/mcpFacet';
import type { PersonColorScheme } from '../../../schemas/personColorScheme';
import type { PersonTimeZone, PoPersonTimeZone } from '../../../schemas/personTimeZone';
import type { PiExtensionHost } from '../../../schemas/piExtensionSupport';
import type { createDirectHarnessRuntime } from '../../../server/directHarnessRuntime';
import type { PoServerScope } from '../../../server/serverScope';
import type { createHeadlessClient } from '../../../services/headlessClient';
import type { ToolPromptEntry } from '../../../services/toolPrompt';
import type { AgentHarnessTool, AgentMessage } from '../../../types/server/directHarnessRuntime';
import type { SessionFrame } from '../../../types/server/session';
import type {
  SessionMcpCapabilitySnapshot,
  SessionSkillDescriptor,
  SessionToolSurface,
  SessionUiResourceDescriptor,
} from '../../../types/server/sessionToolSurface';
import type {
  PoChildParentTools,
  createHeadlessChildSessionServiceProvider,
  createPoChildSessionHookRegistry,
} from '../../child/adapters/headlessChildSessionService';
import type { HeadlessEphemeralForkService } from '../../child/adapters/headlessEphemeralFork';
import type { HeadlessHostOptions } from '../types/headlessHost';
import type { HeadlessSessionHost, HeadlessSessionHostOptions } from '../types/headlessSessionHost';
import type { HeadlessHost } from './headlessHost';
import type { repositoryInstructions } from './headlessSessionComposition';
import type { AnyRecord, AppliedSessionTool, HeadlessTool } from './headlessSessionHostSupport';
import type { createSelectionCommand } from './selectionCommand';

type ModelDependencies = Awaited<ReturnType<NonNullable<HeadlessSessionHostOptions['modelDependencies']>>>;

/**
 * The mutable state composeHeadlessSessionHost's closures share.
 *
 * Built once by the composer and passed to every closure group, so a field reassigned after a
 * closure captured the object stays visible to it.
 */
export interface HeadlessSessionState {
  // Fixed for the session's lifetime.
  readonly cacheRetention: 'none' | 'short' | 'long';
  options: HeadlessSessionHostOptions;
  models: ModelDependencies;
  modelRuntime: ModelDependencies['modelRuntime'];
  platform: HeadlessSessionHostOptions['platform'];
  releaseEnvironment: () => void;
  reportFailure: (message: string, error: unknown) => void;
  instructions: Awaited<ReturnType<typeof repositoryInstructions>>;
  resolved: Awaited<ReturnType<ModelDependencies['resolveModel']>>;
  reportedToolErrors: Set<string>;
  initialSystemPrompt: string;
  /** The discovered AGENTS.md files, or a workflow step's own instructions. */
  projectContextFiles: ModelDependencies['projectContextFiles'];
  /** The repository's ASSISTANTS.md, read whether or not this session is an assistant now. */
  assistantInstructions: ModelDependencies['projectContextFiles'][number] | undefined;
  /** Follows the durable assistant marker, which can change while the session runs. */
  isAssistant: boolean;
  workingDirectoryLine: string;
  readPersonTimeZone: () => PersonTimeZone | undefined;
  personTimeZone: PoPersonTimeZone;
  countTokens: Awaited<ReturnType<typeof loadTokenCounter>>;
  switchBinding: ReturnType<typeof import('./headlessSessionSwitch').bindSessionSwitch>;
  selectionCommand: ReturnType<typeof createSelectionCommand>;
  runtime: Awaited<ReturnType<typeof createDirectHarnessRuntime>>;
  sessionContext: PoSessionContext | undefined;
  entries: AnyRecord[];
  listeners: Set<(frame: SessionFrame) => void>;
  selectionListeners: Set<(selection: PoHeadlessSelection) => void>;
  backgroundWorkListeners: Set<(active: boolean | null) => void>;
  initialSelection: PoHeadlessSelection;
  chatgptLifecycle: AbortController;
  childHookRegistry: ReturnType<typeof createPoChildSessionHookRegistry>;
  childSessionProvider: ReturnType<typeof createHeadlessChildSessionServiceProvider>;
  ephemeralForkService: HeadlessEphemeralForkService;
  unsubscribePresentation: () => void;
  unsubscribeEvents: () => void;
  stop: () => void;
  // Reassigned while the session runs.
  mcpServiceRoot: PoServerScope | undefined;
  promptPreparationFailed: boolean;
  promptPreparationError: unknown;
  headlessReady: boolean;
  preparation: ReturnType<typeof import('./headlessSessionPreparation').createSessionPreparation>;
  admissionLifecycle: AbortController;
  admissionOpen: boolean;
  canAdmit: () => boolean;
  admissionListeners: Set<() => void>;
  notifyAdmission: () => void;
  sessionStarted: boolean;
  toolGuidance: readonly ToolPromptEntry[];
  deviceTimeZone: string | undefined;
  profileTimeZone: string | undefined;
  deviceLocale: string | undefined;
  deviceColorScheme: PersonColorScheme | undefined;
  promptSnapshot: PoHeadlessPromptSnapshot | undefined;
  promptTexts: Readonly<Record<string, string>>;
  builtSystemPrompt: { selection: number; surface: number; text: string } | undefined;
  headlessHost: HeadlessHost | undefined;
  currentModel: ReturnType<ModelDependencies['modelRuntime']['getModel']>;
  publishedAgentModel: string | undefined;
  backgroundJobs?: HeadlessSessionHost['backgroundJobs'];
  backgroundWorkActive: boolean | null;
  backgroundWorkBinding: { dispose(): void } | undefined;
  latestSelection: PoHeadlessSelection;
  requestedProfile: HeadlessSessionHostOptions['requestedProfile'];
  mcpLifecycle: AbortController;
  piHost: PiExtensionHost | undefined;
  client: ReturnType<typeof createHeadlessClient> | undefined;
  disposed: boolean;
  disposePromise: Promise<void> | undefined;
  closeReason: PoHeadlessExecutionContext['session']['closeReason'];
  publishComposition: (selection?: PoHeadlessSelection) => Promise<void>;
  appliedChildTools: readonly AgentHarnessTool<object | undefined>[];
  childRun: NonNullable<PoChildParentTools['childRun']>;
  bindChildTools: NonNullable<PoChildParentTools['bindChild']>;
  logicalRunActive: boolean;
  runMessages: AgentMessage[];
  requiredServerPackages: readonly string[];
  installedServerPackages: readonly string[];
  appliedPackageTools: readonly HeadlessTool[];
  admittedTools: ReturnType<NonNullable<HeadlessHostOptions['admittedTools']>>;
  appliedSessionTools: Map<string, AppliedSessionTool>;
  appliedDescriptions: Map<
    string,
    Pick<HeadlessTool, 'description' | 'promptSnippet' | 'promptGuidelines' | 'promptGuidelineContributions'>
  >;
  appliedSkills: Map<string, { descriptor: SessionSkillDescriptor; content: string }>;
  surfaceRevision: number;
  fastComputerUseContexts?: WeakSet<object>;
  /** Auxiliary conversations by caller ID, least recently answered first. Never saved. */
  auxiliaryConversations?: Map<string, { readonly turns: number; readonly messages: readonly Message[] }>;
  summaryGuards?: WeakMap<object, () => void>;
  toolSurfaceReady: boolean;
  readingSelectionDescriptions?: boolean;
  toolReapplyQueued: boolean;
  mcpSurfaceRevision: number;
  mcpSurfaceReady: boolean;
  appliedMcpCapabilities: SessionMcpCapabilitySnapshot['capabilities'];
  appliedMcpUnavailable: NonNullable<SessionMcpCapabilitySnapshot['unavailable']>;
  appliedMcpTools: Map<string, AppliedSessionTool>;
  appliedMcpSkills: Map<string, { descriptor: SessionSkillDescriptor; skill: PoMcpSkill }>;
  appliedMcpUiResources: Map<string, { descriptor: SessionUiResourceDescriptor; resource: PoMcpUiResource }>;
  mcpRefreshQueued: boolean;
  toolLine: Promise<void>;
  admittedToolSurface: Pick<SessionToolSurface, 'readSurface' | 'invokeTool'> | undefined;
  candidates: HeadlessSessionHostOptions['candidates'];
}
