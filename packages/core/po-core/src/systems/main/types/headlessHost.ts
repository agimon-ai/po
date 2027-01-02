import type {
  PoHeadlessExecutionContext,
  PoHeadlessHostService,
  PoHeadlessSelection,
  PoHeadlessSelectionChange,
  PoHeadlessTool,
  PoHeadlessResource,
} from '../../../exports/headless';
import type { PoServerBundleEntry } from '../../../exports/serverPlugin';
import type { PackageAttribution } from '../../../services/contextProjection';
import type {
  ContextSkillInventory,
  ContextToolInventory,
  ContextToolSource,
} from '../../../services/contextProjection';

export type ResolvedHeadlessResource = Pick<
  PoHeadlessResource,
  'name' | 'kind' | 'description' | 'path' | 'pinned' | 'requestTail'
> & {
  source: string;
  text: string;
};

export interface HeadlessContextInventory {
  readonly mcpGeneration: string | undefined;
  readonly servers: readonly import('../../../schemas/mcpStatus').McpServerSnapshot[];
  readonly providers: readonly { name: string; source: string; generation: number | undefined }[];
  readonly sources: readonly ContextToolSource[];
  readonly skills: readonly ContextSkillInventory[];
  readonly attribution: Readonly<Record<string, PackageAttribution>>;
}

export interface HeadlessHostOptions {
  readonly contextWorkspace?: {
    readonly contextBuildCosts: import('../../../services/contextDetail').ContextBuildCosts;
  };
  readonly resourceIssues?: {
    readonly boundary: string;
    readonly issues: import('@agimon-ai/po-di/readiness').DiResourceIssues;
  };
  candidates: readonly PoServerBundleEntry[];
  selection: PoHeadlessSelection;
  selectionOverrides?: readonly ('preset' | 'domains' | 'profile')[];
  context(selection: PoHeadlessSelection): PoHeadlessExecutionContext;
  settingsSwitch?(): import('../../../schemas/sessionSwitch').SessionSwitchCoordinator | undefined;
  snapshotProfile?(): () => void;
  validateSwitch?(selection: PoHeadlessSelection, change: PoHeadlessSelectionChange): void;
  /** Defer operator selection writes without making the currently applied host unready. */
  scheduleSelection?(
    change: PoHeadlessSelectionChange,
    apply: (change: PoHeadlessSelectionChange) => Promise<void>,
    options?: { atToolBoundary?: boolean },
  ): Promise<void>;
  inspectPrompt?: PoHeadlessHostService['inspectPrompt'];
  readPromptText?: PoHeadlessHostService['readPromptText'];
  previewPrompt?: PoHeadlessHostService['previewPrompt'];
  toolSurface?(): PoHeadlessHostService['toolSurface'];
  inspectSessionMcp?: PoHeadlessHostService['inspectSessionMcp'];
  /** Active MCP tool lookup for durable approval replay when the approved tool is not on the local tool map. */
  resolveApprovedTool?(name: string): PoHeadlessTool | undefined;
  admittedTools?(): {
    packages: ReadonlyMap<string, PoHeadlessTool>;
    pi: readonly ContextToolInventory[];
  };
  applyTools(tools: readonly PoHeadlessTool[]): void | Promise<void>;
  refreshToolDescriptions?: PoHeadlessHostService['refreshToolDescriptions'];
  applyResources(resources: readonly ResolvedHeadlessResource[]): void | Promise<void>;
  resolveSelection?(selection: PoHeadlessSelection): PoHeadlessSelection | Promise<PoHeadlessSelection>;
  validateSelection?(
    selection: PoHeadlessSelection,
    timed: <T>(phase: 'deferred_install', run: () => T | Promise<T>) => Promise<T> | T,
  ): void | Promise<void>;
  /** Layer names the host lets a person approve for this session: workspace-declared locally, org-enabled on cloud. */
  extensionLayers?(): readonly string[];
  /** Session-scoped inventory of active-selection packages expected to provide `contractName`. */
  expectedServiceProviders?(
    contractName: string,
    selection: PoHeadlessSelection,
  ): import('../../../schemas/headless').PoExpectedServiceProvidersResult;
  extensionSource?(
    layer: string,
    entry: PoServerBundleEntry,
  ): Promise<import('../../../schemas/headless').PoSessionExtensionSource | undefined>;
  readonly childOperations?: readonly string[];
  allowedTools?(selection: PoHeadlessSelection): readonly string[] | undefined;
  onApplied?(selection: PoHeadlessSelection, revision: number): void | Promise<void>;
  /** Best-effort timings for each selection, including steps that reject. */
  onSelectionStep?: (
    phase: string,
    durationMs: number,
    packageName: string | undefined,
    details: {
      revision: number;
      cause_kind: 'selection' | 'contributions';
      merged_mutation_count: number;
      dirty_categories_kind: string;
      outcome: 'success' | 'failure';
    },
  ) => void | Promise<void>;
  /** Report the active settlement listener without exposing its arguments or result. */
  showSettlementHook?: (name: string) => () => void;
  /** Best-effort per-hook timings (excluding Po-owned dialog wait time) and startup tail drain. */
  onHookTiming?: (timing: {
    event: string;
    owner: string;
    durationMs: number;
    tailDrainMs?: number;
    failed: boolean;
  }) => void | Promise<void>;
  /** Cumulative milliseconds spent waiting on Po-owned dialogs for this session, subtracted from hook timings. */
  dialogWaitMs?: () => number;
  onError?(error: unknown, source?: 'activity' | 'apply' | 'hook' | 'resource' | 'selection'): void;
}

export interface HeadlessDispatchReadinessState {
  readonly ready: boolean;
  readonly disposed: boolean;
  readonly requestedRevision: number;
  readonly applyingRevision: number;
  readonly appliedRevision: number;
  readonly committedRevision: number;
  readonly failedRevision?: number;
  readonly failure?: unknown;
}

export interface HeadlessSelectionStatus {
  requestedRevision: number;
  appliedRevision: number;
  applyingRevision?: number;
  committedRevision?: number;
  ready: boolean;
  error?: string;
}
