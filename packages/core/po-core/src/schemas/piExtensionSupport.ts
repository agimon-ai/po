import type { FileSystem } from '@agimon-ai/po-agent/env';
import type { Api, Model } from '@earendil-works/pi-ai';

import type { PoExtensionRunnerServerServices } from '../pi/extensionRunnerHost';
import type { PoModelRuntime } from '../services/nodeModelDependencies/type';
import type { ToolPromptEntry } from '../services/toolPrompt';
import type {
  AgentHarnessTool,
  AgentMessage,
  DirectHarnessRuntime,
  HookMap,
  Skill,
  ThinkingLevel,
} from '../types/server/directHarnessRuntime';
import type { PoHeadlessToolResult } from './headlessContent';
import type { PoHeadlessClient } from './headlessSession';
import { defineServiceContract } from './serverScope';

export type PiExtensionRuntime = Pick<
  DirectHarnessRuntime,
  | 'abort'
  | 'appendCustomEntry'
  | 'appendMessage'
  | 'compact'
  | 'conversationId'
  | 'dispatchCommand'
  | 'hasHeadMarker'
  | 'latestNativeCompaction'
  | 'onEvent'
  | 'onPresentationFrame'
  | 'readCustomSnapshots'
  | 'readEntriesFrom'
  | 'readLifecycle'
  | 'readResumeStatistics'
  | 'readSessionIdentity'
  | 'readSessionMetadata'
  | 'readState'
  | 'scanEntries'
  | 'sessionId'
  | 'setLabel'
  | 'setModel'
  | 'setName'
  | 'setThinkingLevel'
  | 'stop'
  | 'submitInternalMessage'
>;

export interface HeadlessPiExtensionsInput {
  readonly runtime: PiExtensionRuntime;
  /** Current model, tracked by the caller because harness session metadata does not carry it. */
  readonly getModel: () => Model<Api> | undefined;
  readonly getThinkingLevel: () => ThinkingLevel;
  /**
   * Resolved at call time, because the host is constructed while the session is still assembling.
   * Backs Pi's extension dialogs, notifications and status text.
   */
  readonly client: () => PoHeadlessClient | undefined;
  /** Borrow services from this session only, never from another conversation. */
  readonly serverServices?: PoExtensionRunnerServerServices;
  readonly onNotice?: (message: string) => void;
  /**
   * Called when a Pi extension tool restriction changes the active set.
   *
   * Po extensions register their restrictions asynchronously, after the first tool apply has
   * already run, so the caller has to re-apply rather than read `tools` once at load.
   */
  readonly onActiveToolsChanged?: () => void;
  /** Measure only: estimated bytes of this session's in-memory Pi history, 0 at shutdown. */
  readonly onHistorySize?: (bytes: number) => void;
}

export interface PiExtensionHost {
  /** Session lifetime tools contributed by Pi extensions, in load order. */
  readonly tools: readonly AgentHarnessTool<object | undefined>[];
  /**
   * System-prompt guidance for those same tools, in the same order.
   *
   * `AgentHarnessTool` has no field for it, so it cannot ride on the harness
   * tool the way it does on a Pi extension definition, and the headless host
   * renders it into the prompt itself.
   */
  readonly toolGuidance: readonly ToolPromptEntry[];
  /** Session lifetime skills contributed by Pi extensions, in discovery order. */
  readonly skills: readonly Skill[];
  executeTool(
    name: string,
    toolCallId: string,
    parameters: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (result: PoHeadlessToolResult) => void,
  ): Promise<PoHeadlessToolResult>;
  hasContextTransform?(): boolean;
  syncHistory?(): Promise<void>;
  /**
   * Pi's `context` event, as one step in the host's transform chain.
   *
   * Returns the messages unchanged when no extension is loaded, so the caller can
   * chain it unconditionally.
   */
  transformContext(messages: AgentMessage[]): Promise<AgentMessage[]>;
  /** Pi's `session_before_compact` event, translated into the harness hook's answer. */
  beforeCompaction(event: HookMap['before_compaction']['event']): Promise<HookMap['before_compaction']['result']>;
  /** Reads a session service from the Pi extension runner root without exposing registration APIs. */
  getService<T>(name: string): T | undefined;
  load(): Promise<void>;
  shutdown(): Promise<void>;
}

export interface ProviderSessionAdmission {
  readonly workspaceId: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
  readonly filesystemId: string;
  readonly files: Pick<FileSystem, 'canonicalPath' | 'fileInfo' | 'readTextFile'>;
  /** In-process proof of the binding that supplied this request. Never serialize or log it. */
  readonly requestToken: object;
}

/**
 * Model field a provider sets to `true` when it consumes Po's prompt metadata itself.
 *
 * Such a provider reads `options.metadata.poUnstablePrompt` (the volatile prompt tail) and
 * `options.metadata.poEntryIndex` and places them after its cache breakpoints, so Po leaves the
 * unstable section out of the system prompt. Without it, Po renders that tail into the system prompt.
 * Pi keeps unknown model fields, so a provider declares this on each registered model definition.
 */
export const PO_PROMPT_METADATA_FIELD = 'poPromptMetadata';

/** True when the model's provider declared {@link PO_PROMPT_METADATA_FIELD}. */
export function supportsPromptMetadata(model: object | undefined): boolean {
  return model !== undefined && (model as Record<string, unknown>)[PO_PROMPT_METADATA_FIELD] === true;
}

export interface PoPiExtensionSupport {
  /** Registers an admitted provider identity and returns its awaitable teardown. */
  bindProviderSession?(sessionId: string, admission: ProviderSessionAdmission): () => Promise<void>;
  /** Tell the bound provider bridge that Stop aborted this session's run (plan P4.4). Feature-detected. */
  fireAbortRun?(sessionId: string): Promise<void>;
  /** Tell the bound provider bridge a new turn started, so it may reuse a kept session (plan P4.4). */
  fireTurnStart?(sessionId: string): Promise<void>;
  resolveProviderPackageEntries(options: {
    readonly cwd: string;
    readonly agentDir: string;
    readonly packages: readonly string[] | undefined;
    readonly onNotice?: (message: string) => void;
  }): Promise<readonly string[]>;
  preload(options: {
    readonly cwd: string;
    readonly agentDir: string;
    readonly models: PoModelRuntime;
    readonly extensionPaths: readonly string[];
    readonly files: Pick<FileSystem, 'readTextFile'>;
    readonly registerProviders?: boolean;
    readonly onNotice?: (message: string) => void;
  }): Promise<((input: HeadlessPiExtensionsInput) => PiExtensionHost) | undefined>;
}

export const PO_PI_EXTENSION_SUPPORT_CONTRACT = defineServiceContract<PoPiExtensionSupport>()(
  'po/pi-extension-support',
  {
    scope: 'host',
    description: 'Resolve and preload configured Pi extensions on a Node host.',
  },
);
