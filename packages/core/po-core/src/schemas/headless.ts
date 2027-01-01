import { defineServiceContract } from '@agimon-ai/po-contract/serverContract';
import type { TSchema } from 'typebox';

import type { SessionMcpCapabilitySnapshot, SessionToolSurface } from '../types/server/sessionToolSurface';
import type { PoCodemodeEffect } from './codemode';
import type {
  PoExpectedServiceProvidersResult,
  PoHeadlessActivity,
  PoHeadlessCapabilitySnapshot,
  PoHeadlessCommand,
  PoHeadlessHook,
  PoHeadlessLifecycleSnapshot,
  PoHeadlessPromptChange,
  PoHeadlessPromptPreview,
  PoHeadlessPromptSnapshot,
  PoHeadlessResource,
} from './headlessCapabilities';
import type { PoHeadlessCondition as PoHeadlessHostCondition } from './headlessCondition';
import type {
  PoHeadlessRegistration,
  PoHeadlessSelection,
  PoHeadlessSelectionApplied,
  PoHeadlessSelectionChange,
  PoSessionExtension,
} from './headlessContent';
import type { PoHeadlessExecutionContext, PoHeadlessTool, PoHeadlessToolRestriction } from './headlessSession';
import type { PoOperationRunner } from './operationHook';
import type { PoServerBundleEntry } from './serverBundle';

export {
  type PoHeadlessSelection,
  PO_EXTENSIONS_STATE,
  PO_EXTENSIONS_OWNER,
  type PoSessionExtensionSource,
  type PoSessionExtension,
  sessionExtensionReceipt,
  approvedExtensionLayers,
  type PoHeadlessSelectionChange,
  type PoHeadlessRefreshAxis,
  type PoHeadlessSelectionApplied,
  type PoHeadlessRegistration,
  type PoHeadlessContent,
  type PoHeadlessToolResult,
  invalidImageReason,
  dropInvalidImages,
  toPoHeadlessToolResult,
} from './headlessContent';
export {
  type PoHeadlessClientRequest,
  type PoHeadlessClient,
  type PoHeadlessModelSettings,
  type PoHeadlessSession,
  type PoVoiceAdmissionReceipt,
  type PoVoicePlacement,
  type PoVoiceSettlement,
  type PoVoicePromptRequest,
  type PoMcpSkillAccess,
  type PoHeadlessToolCompletionRequest,
  type PoHeadlessToolCompletionResult,
  type PoHeadlessModelMetadata,
  type PoHeadlessToolContinuation,
  type PoHeadlessExecutionContext,
  type PoHeadlessCondition,
  type PoHeadlessToolRestriction,
  type PoHeadlessTool,
  type PoSkillRelation,
  type PoCodemodeLink,
  type PoHeadlessCapability,
} from './headlessSession';
export type {
  PoEntryWriteOptions,
  PoHeadlessHistoryReads,
  PoHeadlessInformationalMessage,
  PoMetadataIndexRead,
} from './headlessHistory';
export {
  PO_WEB_SEARCH_CONTRACT,
  PO_WEB_SEARCH_SERVICE,
  type PoWebSearchRequest,
  type PoWebSearchResult,
  type PoWebSearchService,
} from './webSearch';
export {
  type PoHeadlessResource,
  type PoHeadlessCommand,
  type PoHeadlessEventName,
  PO_HEADLESS_HOOK_STAGES,
  type PoHeadlessHookStage,
  type PoHeadlessHookEvent,
  type PoHeadlessCompactionResult,
  type PoHeadlessHookResult,
  type PoHeadlessHook,
  type PoHeadlessActivity,
  isPoHeadlessToolModelVisible,
  type PoHeadlessCapabilitySnapshot,
  type PoHeadlessLifecycleSnapshot,
  type PoHeadlessPromptContribution,
  type PoHeadlessPromptSnapshot,
  type PoHeadlessPromptChange,
  type PoHeadlessPromptPreview,
  PO_LOAD_SKILL_TOOL,
  PO_SEARCH_SKILLS_TOOL,
  type PoExpectedServiceProvidersResult,
} from './headlessCapabilities';

/** Session-only contributions. This is not a Pi ExtensionAPI or a TUI adapter. */
export const PO_HEADLESS_HOST_SERVICE = 'po/headless-host';
/** The session's headless host as an Effect service key; the legacy string key reads the same value. */
export const PoHeadlessHost = defineServiceContract<PoHeadlessHostService>()(PO_HEADLESS_HOST_SERVICE, {
  scope: 'session',
  description: 'The session headless host: tools, commands, resources, hooks and activity registration.',
});

export interface PoHeadlessHostService {
  readonly context: PoHeadlessExecutionContext;
  /** Admitted external execution, sharing native hooks, restrictions and session lifetime. */
  readonly toolSurface?: Pick<SessionToolSurface, 'readSurface' | 'invokeTool'>;
  /** Local inspection only. Undefined while the remote surface is not ready. */
  inspectSessionMcp?(): SessionMcpCapabilitySnapshot | undefined;
  /** The instructions of an applied skill by exact name, or undefined when none is applied. */
  readSkill(name: string): string | undefined;
  /**
   * Names and descriptions of searchable applied skills, without instruction bodies. Pinned guides are left out
   * because the system prompt lists them, unless `includePinned` asks for them, as a non-empty search does.
   */
  listSkills(options?: { includePinned?: boolean }): readonly { readonly name: string; readonly description: string }[];
  /** Check host workflow policy without changing the applied or requested selection. */
  validateSelectionChange?(change: PoHeadlessSelectionChange): void;
  /** Coordinated changes resolve on admission. Use onAccepted for the ID and settlement.
   * Without a coordinator, atToolBoundary defers application to the next tool boundary. */
  changeSelection(
    change: PoHeadlessSelectionChange,
    options?: {
      atToolBoundary?: boolean;
      requestId?: string;
      onAdmission?(admission: import('./sessionSwitch').SessionSwitchAdmission): void;
      onAccepted?(admission: import('./sessionSwitch').SessionSwitchAdmission): void;
      validate?(signal?: AbortSignal): void | Promise<void>;
      afterApply?(): Promise<void>;
    },
  ): Promise<void>;
  /**
   * Layers this session's host lets a person approve beyond the preset, with their current builds.
   * Empty when the host offers none. Read it again before acting: a rebuild changes the receipt.
   */
  sessionExtensions?(): readonly PoSessionExtension[];
  /** Remeasures local source provenance for the current call, including an approved replay. */
  inspectSessionExtension?(layer: string): Promise<PoSessionExtension | undefined>;
  /**
   * Packages in the currently active selection (`default` + active/extra layers, never a layer being enabled)
   * expected to provide `contractName`, or `unknown` when any active-selection package is unresolved/unbuilt.
   */
  expectedServiceProviders?(contractName: string): PoExpectedServiceProvidersResult;
  assertActive(source?: string): void;
  /** Whether a package owns contributions in the currently applied selection. */
  isSourceActive(source: string): boolean;
  /** Live local policy eligibility, ignoring only presentation supersession. Does not imply registration. */
  allowsToolCapability(name: string): boolean;
  /** Whether a condition matches the committed selection. Absent on minimal hosts: callers fail closed for any `when`. */
  matches?(when?: PoHeadlessHostCondition): boolean;
  /** True iff every active tool restriction that sets `effects` includes this effect. */
  allowsEffect?(effect: PoCodemodeEffect): boolean;
  /**
   * Normalize selection before the first successful application only. Disposed with the registering context.
   * Resolvers run in registration order and each may be asynchronous. A resolver that changes the profile
   * decides it for the session, so turn-admission inheritance no longer overrides it; an explicit
   * `changeSelection` still can.
   */
  registerInitialSelectionResolver(
    resolve: (selection: PoHeadlessSelection) => PoHeadlessSelection | Promise<PoHeadlessSelection>,
  ): () => void;
  subscribeSelection(
    listener: (selection: PoHeadlessSelection, applied: PoHeadlessSelectionApplied) => void | Promise<void>,
  ): () => void;
  /** Inspect only a coherently applied generation. A transition returns ready=false and no partial inventory. */
  inspectCapabilities(): PoHeadlessCapabilitySnapshot;
  /** Wait until selection listeners and onApplied settle for the current revision, or fail on abort/error/disposal. */
  awaitDispatchReady?(options?: { signal?: AbortSignal }): Promise<void>;
  /** Applied lifecycle registrations and live-session handler measurements, when supported. */
  inspectLifecycle?(): PoHeadlessLifecycleSnapshot;
  /** The last built system prompt by section and contributor, or undefined before the first build. */
  inspectPrompt?(): PoHeadlessPromptSnapshot | undefined;
  /**
   * Exact text of one section (`section`) or contribution (`contribution`) in that snapshot revision.
   * Undefined when the revision is stale or the id is unknown. Callers must keep it out of logs.
   */
  readPromptText?(input: { revision: number; section?: string; contribution?: string }): string | undefined;
  /** Undefined when the revision is stale. Never mutates the prompt, the snapshot or the session. */
  previewPrompt?(input: {
    revision: number;
    changes: readonly PoHeadlessPromptChange[];
  }): PoHeadlessPromptPreview | undefined;
  registerToolRestriction(restriction: PoHeadlessToolRestriction): PoHeadlessRegistration;
  registerTool<TParameters extends TSchema>(tool: PoHeadlessTool<TParameters>): PoHeadlessRegistration;
  registerResource(resource: PoHeadlessResource): PoHeadlessRegistration;
  /** Hold live prompt reads, not activation, until pending registrations finish. Release on settlement or supersession. */
  deferPromptResources?(): () => void;
  registerCommand(command: PoHeadlessCommand): PoHeadlessRegistration;
  registerHook(hook: PoHeadlessHook): PoHeadlessRegistration;
  registerActivity(activity: PoHeadlessActivity): PoHeadlessRegistration;
  /**
   * The same host, attributing every registration and selection listener to `owner`'s package and handing
   * each one's disposer to `own`, so it ends with the package generation that made it.
   */
  forOwner(owner: PoServerBundleEntry, own: (cleanup: () => void) => void): PoHeadlessHostService;
  /** Runs one direct tool or code-mode member call through the `operation_before`/`operation_after` hooks. */
  runOperation?: PoOperationRunner;
  /** Re-applies the tool surface only when a live tool description changed since the last apply. */
  refreshToolDescriptions?(): Promise<void>;
}
