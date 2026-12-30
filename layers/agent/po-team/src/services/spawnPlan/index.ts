/**
 * Turns `subagent` tool params into a resolved sequence of
 * `AsyncSubagentSpawner.spawn()` calls: SINGLE (one child), PARALLEL (N
 * children, bounded by `concurrency`).
 *
 * WHY THIS IS NEW LOGIC, NOT COMPOSITION:
 * `AsyncSubagentSpawner` is deliberately a per-child primitive -
 * `childIndex`/`fanout` arrive as inputs it does not derive (see that
 * module's header). Nothing else in this package decides "how many
 * children, in what order, at what `childIndex`" from a `subagent` tool
 * call. That decision is this file's job.
 *
 * PREFLIGHT, ALL-OR-NOTHING:
 * `resolveCurrentSubagentDepth`/`preflightSubagentDepth` run once, before
 * anything spawns. A depth refusal throws - a declared plan that cannot run
 * at all should produce one clear refusal, not a partial fan-out.
 * `AgentDiscoveryService.find` resolves and validates every child's agent
 * name up front too, for the same reason: a typo'd agent name is a
 * preflight failure named at the tool boundary, not a spawn error surfacing
 * deep inside one child while its siblings are already running.
 *
 * ONCE THE BATCH HAS STARTED, PER-CHILD FAILURE IS A RESULT, NOT AN
 * EXCEPTION:
 * `runWithConcurrency` never lets one child's rejection abort its siblings,
 * matching `failFast` being opt-in in the schema, not the default. Every
 * child gets an outcome - `{runId, pid}` on success, `{error}` on failure -
 * and the caller (`subagentTool.ts`) decides how to report a mixed batch.
 *
 * WHAT THIS DOES NOT WIRE YET, AND WHY - FLAGGED, NOT SILENTLY GUESSED:
 * - `maxSubagentSpawnsPerSession` (`spawn-budget.ts`) is NOT enforced here.
 *   `preflightSpawnBudget` needs a durable, session-scoped `SpawnBudgetStore`
 *   that accumulates spend ACROSS separate tool calls in the same session;
 *   inventing a fresh store per call would never track real spend and would
 *   be worse than not checking at all (false confidence). Wiring this needs
 *   a real session-scoped store owned by a lifecycle-bound service - a
 *   follow-up, not guessed here.
 * - Fork context is resolved here and requires the parent session's branch;
 *   unavailable fork requests fail closed rather than becoming fresh
 *   launches.
 * - Per-task overrides with no direct `BuildPiArgsInput` field confirmed yet
 *   (`skill`, `toolBudget`, `turnBudget`, `outputSchema`/structured output,
 *   `acceptance`, `output`/`outputMode`) are not mapped into `piArgs` for
 *   v1. Each child still gets its resolved `AgentConfig`'s own defaults
 *   (`systemPromptMode`, `inheritProjectContext`, `inheritSkills`,
 *   `systemPrompt`) - not nothing, just not every param override yet.
 *
 */

import type {
  PoChildSessionForkSource,
  PoChildSessionScope,
  PoChildSessionSender,
  PoChildSessionSource,
  PoChildSessionServiceProvider,
} from '@agimon-ai/po-core/childSession';
import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { parseModelChoice, type ModelChoice, type ModelChoiceTier } from '@agimon-ai/po-core/modelTiers';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { Effect } from 'effect';

import { PoTeamExpectedError } from '../../dataTypes/teamErrors';
import type { InlineAgent } from '../../schemas/subagentTool';
import {
  type ResolvedSubagentCapabilityCeiling,
  SubagentCapabilityPolicyStore,
} from '../../schemas/team/capabilityCeiling';
import type { AgentConfig, AgentScope, AgentDiscoveryContract } from '../../types/agent';
import { PI_RUNTIME_NAME } from '../../types/environment';
import { type AdmissionGateContract, type AdmissionTicket, DEFAULT_ADMISSION_TIMEOUT_MS } from '../admissionGate';
import { type AgentIdentity, claimAgentIdentity } from '../agentIdentity';
import { canonicalizeDiscoveryCwd, type DiscoveryIo, statFollowing } from '../agentProjectRoot';
import { buildSkillInjection, type SkillDiscoveryContract } from '../agentSkills';
import { canExecute } from '../codingAgentHost';
import type { ExtensionConfig } from '../config';
import { preflightSubagentDepth, resolveCurrentSubagentDepth } from '../depthGuard';
import type { McpDirectToolResolver } from '../mcpDirectToolAllowlist';
import { type AvailableModelInfo, type ParentModel, selectAvailableModel } from '../modelFallback';
import {
  findModelInfo,
  getSupportedThinkingLevels,
  splitKnownThinkingSuffix,
  teamTierChoices,
  THINKING_LEVELS,
  type TeamModelTierResolver,
} from '../modelInfo';
import { MAIN_AGENT_SENDER, type NativeRunCoordinatorContract } from '../nativeRunCoordinator';
import type { NativeTeamChannelContract } from '../nativeTeamChannel';
import { isPiRuntime } from '../runtimeRegistry';
import { type ConcurrencyEventReporter, type TeamInvocation, runWithConcurrency } from '../runWithConcurrency';
import type { TeamAgentConfigService } from '../teamAgentConfig';

const CONTEXT_FRESH = 'fresh' as const;
const CONTEXT_FORK = 'fork' as const;
const PI_RUNTIME_REQUIREMENT = `runtime "${PI_RUNTIME_NAME}"`;

type SessionForkCaptureMode = 'tool' | 'settled';

/** A terminal Pi branch: what an external runtime is told to fork from. */
export interface SessionForkSource {
  readonly sessionFile?: string;
  readonly leafId: string;
}

export type SessionForkSourceManager = Pick<
  SessionManager,
  'getSessionFile' | 'getSessionId' | 'getLeafId' | 'getLeafEntry' | 'getHeader' | 'getBranch'
>;

async function readableSessionFile(io: DiscoveryIo, sessionFile: string | undefined): Promise<boolean> {
  if (!sessionFile?.trim()) return false;
  const opened = await io.fs.openBinaryReader(sessionFile, undefined, io.context);
  if (!opened.ok) return false;
  await opened.value.close(io.context);
  return true;
}

/**
 * Why a capture reports a reason instead of a bare `undefined`.
 *
 * Five distinct conditions used to collapse into one `undefined`, and the
 * caller then asserted a cause it had never tested. That is how a missing
 * `captureForkSource` on the server plugin spent a long time looking like a
 * session-format problem. The reason is carried to the throw site so the error
 * names the condition that actually fired.
 */
export type ForkCaptureFailure = 'no-leaf' | 'no-header' | 'unsupported-version' | 'branch-mismatch' | 'no-session-id';

export type ForkCaptureResult =
  | { readonly ok: true; readonly source: SessionForkSource }
  | { readonly ok: false; readonly reason: ForkCaptureFailure };

/** Either host's capture output, plus the absent case when no capture is installed. */
export type ParentForkCapture = ForkCaptureResult | PoChildSessionForkSource | undefined;

const FORK_FAILURE_TEXT: Record<ForkCaptureFailure | 'no-capture-installed', string> = {
  'no-capture-installed': 'this host installed no fork-source capture',
  'no-leaf': 'the parent session has no entry to branch from',
  'no-header': 'the parent session has no readable header',
  'unsupported-version': 'the parent session format cannot be forked',
  'branch-mismatch': 'the parent branch did not resolve to its own leaf',
  'no-session-id': 'the parent session has no identity',
};

export function describeForkFailure(reason: ForkCaptureFailure | 'no-capture-installed' | undefined): string {
  return reason ? FORK_FAILURE_TEXT[reason] : 'the parent session has no capturable branch';
}

/**
 * Map a captured parent branch onto the spawn request's fork fields.
 *
 * A headless host's branch forks a native child inside its own Harness. A
 * terminal Pi capture describes a branch for an external runtime only.
 */
export function forkRequestFields(
  captured: ParentForkCapture,
): Pick<SpawnPlanRequest, 'parentForkSource' | 'parentSessionFile' | 'parentLeafId' | 'parentForkFailure'> {
  if (!captured) return { parentForkFailure: 'no-capture-installed' };
  if ('kind' in captured) return { parentForkSource: captured };
  if (!captured.ok) return { parentForkFailure: captured.reason };
  const { source } = captured;
  return {
    ...(source.sessionFile ? { parentSessionFile: source.sessionFile } : {}),
    parentLeafId: source.leafId,
  };
}

/** Capture an immutable parent branch while excluding an assistant turn whose tool is still executing. */
export async function captureSessionForkSource(
  manager: SessionForkSourceManager,
  mode: SessionForkCaptureMode,
  io: DiscoveryIo,
): Promise<ForkCaptureResult> {
  const leaf = manager.getLeafEntry();
  const leafId =
    mode === 'tool' && leaf?.type === 'message' && leaf.message.role === 'assistant'
      ? leaf.parentId
      : (leaf?.id ?? manager.getLeafId());
  const header = manager.getHeader();
  if (!leafId) return { ok: false, reason: 'no-leaf' };
  if (header?.type !== 'session') return { ok: false, reason: 'no-header' };
  if (header.version !== 3) return { ok: false, reason: 'unsupported-version' };

  const branch = manager.getBranch(leafId);
  if (branch.at(-1)?.id !== leafId) return { ok: false, reason: 'branch-mismatch' };
  if (!manager.getSessionId().trim()) return { ok: false, reason: 'no-session-id' };
  const sessionFile = manager.getSessionFile();
  return {
    ok: true,
    source: {
      leafId,
      ...((await readableSessionFile(io, sessionFile)) ? { sessionFile } : {}),
    },
  };
}

export interface SpawnPlanTaskInput {
  agent: string;
  inlineAgent?: InlineAgent;
  task?: string;
  cwd?: string;
  model?: string;
  strictModel?: boolean;
  runtime?: string;
  context?: typeof CONTEXT_FRESH | typeof CONTEXT_FORK;
  /** The po-task item this run works on, named in its completion wake. */
  teamTask?: { id: string; subject: string; requestId?: string };
}

type ExecutableAgentConfig = Pick<
  AgentConfig,
  | 'name'
  | 'defaultContext'
  | 'defaultReads'
  | 'extensions'
  | 'fallbackModels'
  | 'inheritProjectContext'
  | 'inheritSkills'
  | 'mcpDirectTools'
  | 'model'
  | 'modelSource'
  | 'runtime'
  | 'skills'
  | 'skillPath'
  | 'subagentOnlyExtensions'
  | 'systemPrompt'
  | 'systemPromptMode'
  | 'thinking'
  | 'tools'
> &
  // Catalog agents carry these; an inline agent has neither.
  Partial<Pick<AgentConfig, 'description' | 'filePath'>>;

function resolveEffectiveContext(
  taskInput: SpawnPlanTaskInput,
  agent: Pick<ExecutableAgentConfig, 'defaultContext'>,
): typeof CONTEXT_FRESH | typeof CONTEXT_FORK {
  return taskInput.context ?? agent.defaultContext ?? CONTEXT_FRESH;
}

export interface SpawnPlanRequest {
  /** SINGLE mode: exactly one child. Mutually exclusive with `tasks`. */
  single?: SpawnPlanTaskInput;
  /** PARALLEL mode: N children, fanned out. Mutually exclusive with `single`. */
  tasks?: SpawnPlanTaskInput[];
  /** Max children in flight at once for PARALLEL mode. Ignored for SINGLE. Defaults to `config.parallel.concurrency` or 4. */
  concurrency?: number;
  /** Fallback cwd for any task that omits its own. */
  cwd: string;
  agentScope: AgentScope;
  /** Explicit owner scope forwarded to every child runtime. */
  sessionScope: PoChildSessionScope;
  /** Environment admitted to this parent session, forwarded only to native children. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Parent identity retained for delegation correlation. */
  parentSessionId?: string;
  /** The parent's branch a native fork child starts from. */
  parentForkSource?: PoChildSessionForkSource;
  /** Why no parent branch was captured, so a refused fork can name its cause. */
  parentForkFailure?: ForkCaptureFailure | 'no-capture-installed';
  /** External-runtime parent source fields. */
  parentSessionFile?: string;
  parentLeafId?: string;
  artifacts?: boolean;
  /** Authenticated models reported by the live parent host. Undefined for callers without a host context. */
  availableModels?: AvailableModelInfo[];
  /** The live parent model, forwarded only for Pi child selection. */
  parentModel?: ParentModel;
  /** Host model tier fallbacks (`standard` and higher, healthy), tried after Team models and before the parent model. */
  tierModels?: readonly string[];
  /** Optional host model tier resolver for expanding tier names in planning, agent or Team defaults. */
  modelTiers?: TeamModelTierResolver;
  /** Live parent selection, shared by direct and delegated launches. */
  parentSelection?: PoHeadlessSelection;
  /** Overrides `resolveCurrentSubagentDepth()`'s own env read - a test seam, not a runtime path. */
  currentDepth?: number;
  /** Which runtime executes every child of this request. Defaults per agent, then to `pi`. */
  runtime?: string;
  /** Stable Pi tool-call identity used to correlate this batch. */
  operationId?: string;
  /** Run ids persisted by the operation journal before any process starts. */
  preallocatedRunIds?: string[];
  /** Who gave these tasks. Defaults to the main agent, whose tools are every other launcher. */
  sender?: PoChildSessionSender;
  /** Awaited inline runs inherit skills and bounded foreground tools, not delegation or intercom. */
  awaitedInline?: boolean;
  /** The requester consumes the result itself, so the completion is never announced to the main agent. */
  silent?: boolean;
  purpose?: 'background-review';
  signal?: AbortSignal;
}

/** Everything one child spawn needs. An object because this reached ten positional parameters. */
interface SpawnOneChildInput {
  runId: string;
  awaitedInline?: boolean;
  silent?: boolean;
  purpose?: 'background-review';
  signal?: AbortSignal;
  operationId?: string;
  agentConfig: ExecutableAgentConfig;
  identity: AgentIdentity;
  excludeTools?: string[];
  teamPackageModels?: readonly string[];
  tierModels?: readonly string[];
  expandedTiers?: ResolvedTierChains;
  teamThinking?: string;
  workflowPreferences: WorkflowPreferences;
  planningPreferences: WorkflowPreferences;
  capabilityCeiling?: ResolvedSubagentCapabilityCeiling;
  taskInput: SpawnPlanTaskInput;
  childIndex: number;
  fanout: boolean;
  fallbackCwd: string;
  parentSessionId: string | undefined;
  parentForkSource: PoChildSessionForkSource | undefined;
  sender?: PoChildSessionSender;
  sessionScope: PoChildSessionScope;
  environment: Readonly<Record<string, string | undefined>>;
  parentSessionFile: string | undefined;
  maxLiveRuns: number;
  admissionTimeoutMs: number;
  handshakeTimeoutMs: number | undefined;
  artifacts: boolean | undefined;
  artifactDir: ExtensionConfig['artifactDir'];
  availableModels: AvailableModelInfo[] | undefined;
  parentModel: ParentModel | undefined;
  runtime: string | undefined;
  skillProjectionCache: Map<string, ChildSkillProjection>;
}

export interface SpawnPlanChildOutcome {
  agent: string;
  task: string;
  /** This spawn's position among its siblings. Always 0 for SINGLE mode. */
  childIndex: number;
  runId?: string;
  model?: string;
  /** The generated addressable identity, for example `alan-reviewer-3`. */
  identity?: string;
  /** True when this run came from a one-shot inline agent definition. */
  inline?: boolean;
  pid?: number;
  error?: string;
  warning?: string;
}

export interface SpawnPlanResult {
  outcomes: SpawnPlanChildOutcome[];
}

const DEFAULT_PARALLEL_CONCURRENCY = 4;
/**
 * Hard ceiling on how many children one PARALLEL call may DECLARE.
 *
 * `concurrency` does NOT bound this, and cannot: `spawnOneChild` resolves as
 * soon as its child confirms it started, and the child then runs detached. So
 * `runWithConcurrency` throttles how fast children are STARTED, not how many
 * are running - `{tasks: [8], concurrency: 4}` ends up with eight live model
 * processes, not four. 30 lets one call fan a whole swarm out.
 *
 * This is a per-call declaration limit and nothing more. What actually bounds
 * live children across concurrent calls is `AdmissionGate`
 * (`runs/shared/admissionGate.ts`), which every spawn passes through.
 */
const DEFAULT_PARALLEL_MAX_TASKS = 30;
/**
 * Process-wide ceiling on children ALIVE at once.
 *
 * Defaulted to `DEFAULT_PARALLEL_MAX_TASKS` so a single call's width is
 * exactly what it was before the gate existed; the only behaviour that
 * changes is that a second overlapping call now queues instead of stacking
 * another full batch on the machine. Raise or lower it with
 * `parallel.maxLiveRuns` in the subagent config, and bound the queue wait with
 * `parallel.admissionTimeoutMs`. It is deliberately NOT derived from the host's
 * cores or memory: a number measured on one machine is not a default.
 */
const DEFAULT_MAX_LIVE_RUNS = DEFAULT_PARALLEL_MAX_TASKS;

function appendPromptSection(prompt: string, section: string): string {
  if (!section) return prompt;
  return prompt ? `${prompt}\n\n${section}` : section;
}

interface ChildSkillProjection {
  systemPrompt: string;
  requireReadTool: boolean;
  warnings: string[];
}

interface WorkflowPreferences {
  subagentModel?: string;
  subagentThinking?: string;
}

function readWorkflowPreferences(payload: string | undefined): WorkflowPreferences {
  if (payload === undefined) return {};
  const invalid = (detail: string) =>
    new PoTeamExpectedError({
      code: ERROR_CODE_INVALID_REQUEST,
      detail: `WORKFLOW_RUN_CONFIG ${detail}`,
      retryable: false,
      recovery: 'Provide a JSON object with optional nonblank subagentModel and recognized subagentThinking.',
    });
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw invalid('must contain valid JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('must be a JSON object.');
  const preferences: WorkflowPreferences = {};
  for (const key of ['subagentModel', 'subagentThinking'] as const) {
    if (!(key in value)) continue;
    const field = (value as Record<string, unknown>)[key];
    if (typeof field !== 'string' || !field.trim()) throw invalid(`${key} must be a nonblank string.`);
    preferences[key] = field.trim();
  }
  if (preferences.subagentThinking && !THINKING_LEVELS.some((level) => level === preferences.subagentThinking)) {
    throw invalid(`subagentThinking must be one of: ${THINKING_LEVELS.join(', ')}.`);
  }
  return preferences;
}

interface ResolvedModelSelection {
  thinking?: string;
  primaryModel: string | undefined;
  fallbackModels: string[];
  model: string | undefined;
  /** The agent's thinking level, dropped because the selected model does not offer it. */
  unsupportedThinking?: string;
}

type ResolvedTierChains = Readonly<Partial<Record<ModelChoiceTier, readonly ModelChoice[]>>>;

/**
 * Expand a single model setting in place when it names a host model tier (`fast` | `standard` | `strong`).
 * Keeps each tier choice's thinking unless an explicit thinking key is set; custom values pass through untouched.
 */
function expandModelChoice(
  spec: string | undefined,
  expandedTiers: ResolvedTierChains | undefined,
  explicitThinking: string | false | undefined,
): string[] {
  if (!spec?.trim()) return [];
  const parsed = parseModelChoice(spec);
  if (parsed?.kind !== 'tier') return [spec];
  const choices = expandedTiers?.[parsed.tier];
  if (!choices || choices.length === 0) return [];
  const keepTierThinking = explicitThinking === undefined || explicitThinking === '';
  return choices.map((choice) =>
    keepTierThinking && choice.thinking ? `${choice.model}:${choice.thinking}` : choice.model,
  );
}

function resolvedModelSelection(
  taskInput: SpawnPlanTaskInput,
  agentConfig: Pick<ExecutableAgentConfig, 'model' | 'modelSource' | 'fallbackModels' | 'thinking'>,
  runtime: string,
  parentModel: ParentModel | undefined,
  availableModels: AvailableModelInfo[] | undefined,
  teamPackageModels: readonly string[] | undefined,
  preferences: WorkflowPreferences,
  planning: WorkflowPreferences = {},
  teamThinking?: string,
  tierModels: readonly string[] = [],
  expandedTiers?: ResolvedTierChains,
): ResolvedModelSelection {
  const parentModelId = isPiRuntime(runtime) && parentModel ? `${parentModel.provider}/${parentModel.id}` : undefined;
  const planningModels = expandModelChoice(planning.subagentModel, expandedTiers, planning.subagentThinking);
  const planningModelSet = new Set(planningModels);
  // A Team default already leads teamPackageModels; a model picked for this agent stays with the agent.
  const defaultSource =
    agentConfig.modelSource?.type === 'packages.team.defaultModel' ||
    agentConfig.modelSource?.type === 'config.subagents.model';
  const agentPrimaryModels = defaultSource
    ? []
    : expandModelChoice(agentConfig.model, expandedTiers, agentConfig.thinking);
  const agentModels = [...agentPrimaryModels, ...(agentConfig.fallbackModels ?? [])];
  const expandedTeamModels =
    teamPackageModels && teamPackageModels.length > 0
      ? [...expandModelChoice(teamPackageModels[0], expandedTiers, teamThinking), ...teamPackageModels.slice(1)]
      : [];
  const ordered = isPiRuntime(runtime)
    ? [
        taskInput.model,
        preferences.subagentModel,
        ...planningModels,
        ...agentModels,
        ...expandedTeamModels,
        ...tierModels,
        parentModelId,
      ]
    : [
        taskInput.model,
        preferences.subagentModel,
        ...planningModels,
        ...agentModels,
        ...expandedTeamModels,
        ...tierModels,
      ];
  const strictModel = taskInput.strictModel ? taskInput.model : undefined;
  if (strictModel !== undefined && !availableModels?.some((item) => item.fullId === strictModel)) {
    throw new PoTeamExpectedError({
      code: ERROR_CODE_MODEL_UNAVAILABLE,
      detail: `Requested model '${strictModel}' is unavailable. Authenticate it or choose an available provider/model ID.`,
      retryable: false,
      recovery: 'Use an exact authenticated provider/model ID.',
    });
  }
  const candidates = strictModel
    ? [strictModel]
    : ordered.filter((candidate): candidate is string => Boolean(candidate?.trim()));
  const [primaryModel, ...fallbackModels] = candidates;
  const agentThinking = typeof agentConfig.thinking === 'string' ? agentConfig.thinking : undefined;
  // Providers differ in the levels they offer, so a level the selected model lacks resolves to the default.
  // Without the model's details there is nothing to compare, so the level stands.
  const fits = (level: string | undefined, model: string | undefined): string | undefined => {
    const info = level ? findModelInfo(model, availableModels) : undefined;
    return info && !getSupportedThinkingLevels(info).some((supported) => supported === level) ? undefined : level;
  };
  const teamThinkingFor = (model: string | undefined): string | undefined =>
    agentConfig.thinking === false ? undefined : fits(teamThinking, model);
  const unsupported = (model: string | undefined): string | undefined =>
    agentThinking && !fits(agentThinking, model) ? agentThinking : undefined;
  if (
    !preferences.subagentModel &&
    !preferences.subagentThinking &&
    !planning.subagentModel &&
    !planning.subagentThinking
  ) {
    const model = strictModel ?? selectAvailableModel(primaryModel, fallbackModels, availableModels);
    const selectedSuffix = model ? splitKnownThinkingSuffix(model).thinkingSuffix.slice(1) : undefined;
    const unsupportedThinking = unsupported(model);
    return {
      primaryModel,
      fallbackModels,
      model,
      thinking: fits(agentThinking, model) ?? (selectedSuffix || undefined) ?? teamThinkingFor(model),
      ...(unsupportedThinking ? { unsupportedThinking } : {}),
    };
  }
  // Resolve candidates separately so a rejected candidate never contributes thinking.
  let model: string | undefined;
  let selectedCandidate: string | undefined;
  for (const candidate of candidates) {
    model = strictModel ?? selectAvailableModel(candidate, [], availableModels);
    if (model) {
      selectedCandidate = candidate;
      break;
    }
  }
  const selectedSuffix = model ? splitKnownThinkingSuffix(model).thinkingSuffix.slice(1) : undefined;
  const explicitThinking = selectedCandidate === taskInput.model ? selectedSuffix : undefined;
  const planningThinking =
    !planning.subagentModel || (selectedCandidate !== undefined && planningModelSet.has(selectedCandidate))
      ? planning.subagentThinking
      : undefined;
  const workflowPreferenceThinking =
    !preferences.subagentModel ||
    selectedCandidate === preferences.subagentModel ||
    selectedCandidate === taskInput.model
      ? preferences.subagentThinking
      : undefined;
  const preferredThinking = workflowPreferenceThinking || planningThinking;
  const thinking =
    explicitThinking || preferredThinking || selectedSuffix || fits(agentThinking, model) || teamThinkingFor(model);
  const unsupportedThinking = explicitThinking || preferredThinking || selectedSuffix ? undefined : unsupported(model);
  const workflowThinking =
    !explicitThinking && (preferredThinking || (selectedCandidate === preferences.subagentModel && selectedSuffix));
  const modelInfo = findModelInfo(model, availableModels);
  if (
    isPiRuntime(runtime) &&
    workflowThinking &&
    modelInfo &&
    !getSupportedThinkingLevels(modelInfo).some((level) => level === thinking)
  ) {
    throw new PoTeamExpectedError({
      code: ERROR_CODE_INVALID_REQUEST,
      detail: `Subagent thinking '${thinking}' is unsupported by model '${modelInfo.fullId}'.`,
      retryable: false,
      recovery: `Choose a supported thinking level: ${getSupportedThinkingLevels(modelInfo).join(', ')}.`,
    });
  }
  // Native CLI resolution gives a model suffix priority over the thinking argument.
  // Remove only a known suffix displaced by workflow thinking, never a task override.
  if (model && selectedSuffix && !explicitThinking && preferredThinking) {
    model = splitKnownThinkingSuffix(model).baseModel;
  }
  return { primaryModel, fallbackModels, model, thinking, ...(unsupportedThinking ? { unsupportedThinking } : {}) };
}

export interface SpawnPlannerContract {
  /**
   * Resolves the plan and spawns every child. Throws on any PREFLIGHT
   * failure (bad request shape, depth exceeded, unknown agent) before
   * anything spawns. Never throws for an individual child's spawn failure
   * once the batch has started - that is a `{error}` outcome instead.
   */
  spawn(request: SpawnPlanRequest, config: ExtensionConfig): Promise<SpawnPlanResult>;
}

const ERROR_CODE_AGENT_NOT_FOUND = 'agent_not_found' as const;
const ERROR_CODE_INVALID_REQUEST = 'invalid_request' as const;
const ERROR_CODE_MODEL_UNAVAILABLE = 'model_unavailable' as const;
const ERROR_CODE_OPERATION_CONFLICT = 'operation_conflict' as const;
const ERROR_CODE_RUNTIME_UNAVAILABLE = 'runtime_unavailable' as const;
const ERROR_CODE_UNSUPPORTED_CONTEXT = 'unsupported_context' as const;
const ERROR_CODE_UNSUPPORTED_OPERATION = 'unsupported_operation' as const;

export class SpawnPlanner implements SpawnPlannerContract {
  constructor(
    private readonly io: DiscoveryIo,
    private readonly agents: AgentDiscoveryContract,
    private readonly policies: SubagentCapabilityPolicyStore = new SubagentCapabilityPolicyStore(),
    private readonly skills?: SkillDiscoveryContract,
    private readonly reportConcurrencyEvent?: ConcurrencyEventReporter,
    _mcpToolResolver?: McpDirectToolResolver,
    private readonly admission?: AdmissionGateContract,
    private readonly childSessions?: PoChildSessionServiceProvider,
    private readonly nativeRuns?: NativeRunCoordinatorContract,
    private readonly teamChannel?: Pick<NativeTeamChannelContract, 'createNativeChildIntercom'>,
    private readonly environment: Readonly<Record<string, string | undefined>> = {},
    private readonly agentConfig?: Pick<TeamAgentConfigService, 'current'>,
    private readonly invocation?: TeamInvocation,
    private readonly modelTiers?: () => TeamModelTierResolver | undefined,
  ) {}

  /** Parent mode provenance at launch, stored with each run so its result is tagged where it was launched. */
  private originContext?: () => { readonly modes?: readonly string[]; readonly planFlavor?: string };

  setOriginContext(read: () => { readonly modes?: readonly string[]; readonly planFlavor?: string }): void {
    this.originContext = read;
  }

  private origin(): { originModes?: string[]; planFlavor?: string } {
    try {
      const context = this.originContext?.();
      return {
        ...(context?.modes?.length ? { originModes: [...context.modes] } : {}),
        ...(context?.planFlavor ? { planFlavor: context.planFlavor } : {}),
      };
    } catch {
      // Provenance only tags history; a failing reader never blocks a launch.
      return {};
    }
  }

  protected generateRunId(): string {
    return crypto.randomUUID();
  }

  protected async validateCwd(cwd: string): Promise<void> {
    const stat = await statFollowing(this.io, cwd);
    if (!stat) {
      throw new PoTeamExpectedError({
        code: ERROR_CODE_INVALID_REQUEST,
        detail: `Working directory '${cwd}' does not exist.`,
        retryable: false,
        recovery: 'Retry with an existing directory.',
      });
    }
    if (stat.kind !== 'directory') {
      throw new PoTeamExpectedError({
        code: ERROR_CODE_INVALID_REQUEST,
        detail: `Working directory '${cwd}' is not a directory.`,
        retryable: false,
        recovery: 'Retry with an existing directory.',
      });
    }
  }

  protected async executableAvailable(command: string): Promise<boolean> {
    if (this.io.path.isAbsolute(command) || command.includes(this.io.path.sep))
      return canExecute(command, this.io.fs, this.io.context);
    for (const directory of (this.environment.PATH ?? '')
      .split(this.io.path.sep === '\\' ? ';' : ':')
      .filter(Boolean)) {
      // Try the next PATH entry when this candidate is absent or inaccessible.
      if (await canExecute(this.io.path.join(directory, command), this.io.fs, this.io.context)) return true;
    }
    return false;
  }

  private resolveTaskList(request: SpawnPlanRequest): SpawnPlanTaskInput[] {
    const hasSingle = request.single !== undefined;
    const hasTasks = request.tasks !== undefined;
    if (hasSingle === hasTasks) {
      throw new PoTeamExpectedError({
        code: ERROR_CODE_INVALID_REQUEST,
        detail: 'A run requires exactly one of internal single or tasks representations.',
        retryable: false,
        recovery: 'Submit a non-empty requests array.',
      });
    }
    if (hasSingle) return [request.single!];
    if (!request.tasks || request.tasks.length === 0) {
      throw new PoTeamExpectedError({
        code: ERROR_CODE_INVALID_REQUEST,
        detail: 'A run requires at least one entry in its requests collection.',
        retryable: false,
        recovery: 'Submit a non-empty requests array.',
      });
    }
    return request.tasks;
  }

  private async resolveAgentOrThrow(name: string, cwd: string, scope: AgentScope) {
    const resolved = await this.agents.find(cwd, scope, name);
    if (!resolved) {
      const candidates = (await this.agents.discover(cwd, scope)).agents.map((agent) => agent.name).toSorted();
      throw new PoTeamExpectedError({
        code: ERROR_CODE_AGENT_NOT_FOUND,
        detail: `Unknown agent '${name}'.${candidates.length ? ` Available: ${candidates.join(', ')}.` : ' No agents are visible from this directory.'}`,
        retryable: false,
        recovery:
          'Retry with an exact name from the Available list, or use an inline agent. team.agents() and subagent({"action":"agents"}) show descriptions.',
      });
    }
    return resolved;
  }

  private async resolveExecutableAgent(
    taskInput: SpawnPlanTaskInput,
    cwd: string,
    scope: AgentScope,
    inheritParent = false,
  ): Promise<ExecutableAgentConfig> {
    if (!taskInput.inlineAgent) return this.resolveAgentOrThrow(taskInput.agent, cwd, scope);
    return {
      name: taskInput.agent.trim(),
      systemPromptMode: 'append',
      inheritProjectContext: true,
      inheritSkills: inheritParent,
      systemPrompt: taskInput.inlineAgent.systemPrompt.trim(),
      ...(taskInput.inlineAgent.tools ? { tools: [...taskInput.inlineAgent.tools] } : {}),
      defaultContext: CONTEXT_FRESH,
      runtime: PI_RUNTIME_NAME,
    };
  }

  private async projectDefaultReads(
    defaultReads: string[] | undefined,
    childCwd: string,
    agentName: string,
  ): Promise<ChildSkillProjection> {
    if (!defaultReads?.length) return { systemPrompt: '', requireReadTool: false, warnings: [] };

    const seen = new Set<string>();
    const readablePaths: string[] = [];
    const missingPaths: string[] = [];
    for (const configuredPath of defaultReads) {
      const trimmed = configuredPath.trim();
      if (!trimmed) continue;
      const resolvedPath = this.io.path.isAbsolute(trimmed)
        ? this.io.path.normalize(trimmed)
        : this.io.path.resolve(childCwd, trimmed);
      const identity = await canonicalizeDiscoveryCwd(this.io, resolvedPath);
      if (seen.has(identity)) continue;
      seen.add(identity);
      try {
        if ((await statFollowing(this.io, resolvedPath))?.kind === 'file') readablePaths.push(resolvedPath);
        else missingPaths.push(resolvedPath);
      } catch {
        missingPaths.push(resolvedPath);
      }
    }

    const systemPrompt =
      readablePaths.length > 0
        ? [
            'Read these configured paths before broad repository discovery:',
            ...readablePaths.map((readPath) => `- ${readPath}`),
            'If a listed path does not provide enough context, name the concrete missing dependency before searching narrowly for it.',
          ].join('\n')
        : '';
    return {
      systemPrompt,
      requireReadTool: readablePaths.length > 0,
      warnings:
        missingPaths.length > 0
          ? [`Agent '${agentName}' could not read optional default paths: ${missingPaths.join(', ')}.`]
          : [],
    };
  }

  private async projectConfiguredSkills(
    agentConfig: ExecutableAgentConfig,
    childCwd: string,
    requestCwd: string,
    runtime: string,
    cache: Map<string, ChildSkillProjection>,
  ): Promise<ChildSkillProjection> {
    const cacheKey = JSON.stringify([
      await canonicalizeDiscoveryCwd(this.io, childCwd),
      await canonicalizeDiscoveryCwd(this.io, requestCwd),
      runtime,
      agentConfig.name,
      agentConfig.systemPrompt,
      agentConfig.skills ?? [],
      agentConfig.skillPath ?? [],
      agentConfig.defaultReads ?? [],
    ]);
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    if (!isPiRuntime(runtime)) {
      const projection = { systemPrompt: agentConfig.systemPrompt, requireReadTool: false, warnings: [] };
      cache.set(cacheKey, projection);
      return projection;
    }

    const defaultReads = await this.projectDefaultReads(agentConfig.defaultReads, childCwd, agentConfig.name);
    let skillInjection = '';
    let skillWarnings: string[] = [];
    if (agentConfig.skills?.length) {
      if (!this.skills) throw new Error('Skill discovery is unavailable for configured child skills.');
      const resolution = await this.skills.resolveSkillsWithFallback(
        agentConfig.skills,
        childCwd,
        requestCwd,
        agentConfig.skillPath,
        requestCwd,
      );
      skillInjection = buildSkillInjection(resolution.resolved);
      skillWarnings =
        resolution.missing.length > 0
          ? [
              `Agent '${agentConfig.name}' could not resolve configured skills: ${resolution.missing.join(', ')}; launched with resolved skills only.`,
            ]
          : [];
    }

    const projection = {
      systemPrompt: appendPromptSection(
        appendPromptSection(agentConfig.systemPrompt, skillInjection),
        defaultReads.systemPrompt,
      ),
      requireReadTool: skillInjection.length > 0 || defaultReads.requireReadTool,
      warnings: [...skillWarnings, ...defaultReads.warnings],
    };
    cache.set(cacheKey, projection);
    return projection;
  }

  /**
   * Spawns exactly one child and returns its outcome. Shared by `spawn()`
   * (SINGLE/PARALLEL) and `spawnChain()`'s per-step/per-parallel-group-child
   * calls, so the `AsyncSubagentSpawnInput` mapping exists in exactly one
   * place. Never throws - a spawn failure becomes an `{error}` outcome, per
   * the "preflight throws, per-child failure does not" split documented in
   * the module header.
   */
  private async spawnOneChild(input: SpawnOneChildInput): Promise<SpawnPlanChildOutcome> {
    const {
      runId,
      awaitedInline,
      silent,
      signal,
      agentConfig,
      identity,
      capabilityCeiling,
      excludeTools,
      teamPackageModels,
      tierModels,
      expandedTiers,
      teamThinking,
      workflowPreferences,
      planningPreferences,
      taskInput,
      childIndex,
      fallbackCwd,
      parentSessionId,
      parentForkSource,
      sessionScope,
      environment,
      maxLiveRuns,
      admissionTimeoutMs,
      availableModels,
      parentModel,
      runtime,
      skillProjectionCache,
      sender,
    } = input;
    const cwd = taskInput.cwd ?? fallbackCwd;
    const task = taskInput.task ?? '';
    const effectiveContext = resolveEffectiveContext(taskInput, agentConfig);
    const effectiveRuntime = taskInput.runtime ?? runtime ?? agentConfig.runtime ?? PI_RUNTIME_NAME;
    const modelSelection = resolvedModelSelection(
      taskInput,
      agentConfig,
      effectiveRuntime,
      parentModel,
      availableModels,
      teamPackageModels,
      workflowPreferences,
      planningPreferences,
      teamThinking,
      tierModels,
      expandedTiers,
    );
    if (modelSelection.primaryModel && availableModels !== undefined && !modelSelection.model) {
      return {
        agent: agentConfig.name,
        identity: identity.identity,
        inline: identity.inline,
        task,
        childIndex,
        error: `No authenticated model is available for '${agentConfig.name}'. Checked: ${[
          modelSelection.primaryModel,
          ...modelSelection.fallbackModels,
        ].join(', ')}.`,
      };
    }

    let skillProjection: ChildSkillProjection;
    try {
      skillProjection = await this.projectConfiguredSkills(
        agentConfig,
        cwd,
        fallbackCwd,
        effectiveRuntime,
        skillProjectionCache,
      );
    } catch (error) {
      return {
        agent: agentConfig.name,
        identity: identity.identity,
        inline: identity.inline,
        task,
        childIndex,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const warnings = [
      ...(modelSelection.primaryModel &&
      modelSelection.model &&
      !selectAvailableModel(modelSelection.primaryModel, [], availableModels)
        ? [`[fallback] ${modelSelection.primaryModel} is unavailable. Using ${modelSelection.model}.`]
        : []),
      ...(modelSelection.unsupportedThinking
        ? [
            `[fallback] ${modelSelection.model} does not offer thinking '${modelSelection.unsupportedThinking}'. Using ${modelSelection.thinking ?? 'its default'}.`,
          ]
        : []),
      ...skillProjection.warnings,
    ];
    const warning = warnings.length > 0 ? warnings.join(' ') : undefined;

    const admission = this.admission;
    if (!admission) throw new Error('Po Team spawn admission is not configured.');
    let ticket: AdmissionTicket;
    try {
      ticket = await admission.admit({
        sessionScope,
        maxLiveRuns,
        timeoutMs: admissionTimeoutMs,
        ...(signal ? { signal } : {}),
        ...(this.reportConcurrencyEvent ? { report: this.reportConcurrencyEvent } : {}),
      });
    } catch (error) {
      return {
        agent: agentConfig.name,
        task,
        childIndex,
        error: error instanceof Error ? error.message : String(error),
        ...(warning ? { warning } : {}),
      };
    }

    try {
      signal?.throwIfAborted();
      if (isPiRuntime(effectiveRuntime)) {
        if (!this.nativeRuns || !this.childSessions?.get())
          throw new Error('The native Team run coordinator is unavailable.');
        const scope = sessionScope;
        const source: PoChildSessionSource =
          effectiveContext === CONTEXT_FORK
            ? (parentForkSource ??
              (() => {
                throw new Error("Native fork input requires the parent session's branch.");
              })())
            : { kind: 'fresh' };
        const intercom =
          awaitedInline || input.purpose === 'background-review'
            ? undefined
            : this.teamChannel?.createNativeChildIntercom({
                rootSessionId: scope.rootSessionId,
                agent: agentConfig.name,
                identity: identity.identity,
                inline: identity.inline,
                runId,
                childIndex,
                task: { id: runId, subject: task },
              });
        let child: Awaited<ReturnType<NativeRunCoordinatorContract['start']>>;
        try {
          const admissionCeiling = this.policies.resolve(capabilityCeiling);
          child = await this.nativeRuns.start(
            parentSessionId ?? scope.rootSessionId,
            {
              runId,
              parentSessionId: parentSessionId ?? scope.rootSessionId,
              scope,
              source,
              agent: agentConfig.name,
              task,
              ...(warning ? { meta: { warning } } : {}),
              sender: sender ?? MAIN_AGENT_SENDER,
              cwd,
              ...(modelSelection.model ? { model: modelSelection.model } : {}),
              ...(typeof modelSelection.thinking === 'string' ? { thinking: modelSelection.thinking } : {}),
              ...(skillProjection.systemPrompt ? { systemPrompt: skillProjection.systemPrompt } : {}),
              systemPromptMode: agentConfig.systemPromptMode,
              ...(agentConfig.extensions ? { extensions: agentConfig.extensions } : {}),
              ...(agentConfig.subagentOnlyExtensions
                ? { subagentOnlyExtensions: agentConfig.subagentOnlyExtensions }
                : {}),
              ...(agentConfig.tools
                ? { tools: [...new Set([...agentConfig.tools, ...(admissionCeiling?.requiredTools ?? [])])] }
                : {}),
              ...(excludeTools ? { excludeTools } : {}),
              ...(agentConfig.skills ? { skills: agentConfig.skills } : {}),
              ...(agentConfig.mcpDirectTools ? { mcpDirectTools: agentConfig.mcpDirectTools } : {}),
              ...(admissionCeiling ? { capabilityCeiling: admissionCeiling } : {}),
              ...(intercom ? { intercom } : {}),
              environment,
            },
            // Carried beside the core child request rather than inside it, so a
            // Team-only concept does not widen the shared child contract.
            {
              identity: identity.identity,
              inline: identity.inline,
              ...(input.purpose ? { purpose: input.purpose } : {}),
              ...(awaitedInline
                ? { awaited: true, delivery: 'silent' as const }
                : silent || taskInput.teamTask
                  ? { delivery: 'silent' as const }
                  : {}),
              ...(agentConfig.description ? { agentDescription: agentConfig.description } : {}),
              ...(agentConfig.filePath ? { agentFilePath: agentConfig.filePath } : {}),
              ...(taskInput.teamTask ? { teamTask: { ...taskInput.teamTask } } : {}),
              ...this.origin(),
            },
            signal,
          );
        } catch (error) {
          intercom?.dispose?.();
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        }
        return {
          agent: agentConfig.name,
          identity: identity.identity,
          inline: identity.inline,
          task,
          childIndex,
          runId: child.runId,
          ...(modelSelection.model ? { model: splitKnownThinkingSuffix(modelSelection.model).baseModel } : {}),
          ...(warning ? { warning } : {}),
        };
      }
      throw new Error('External Team execution is retired. Use native Pi delegation.');
    } catch (error) {
      return {
        agent: agentConfig.name,
        identity: identity.identity,
        inline: identity.inline,
        task,
        childIndex,
        error: error instanceof Error ? error.message : String(error),
        ...(warning ? { warning } : {}),
      };
    } finally {
      // Once spawn resolves, direct child events make the run visible to the
      // injected live counter, so only the reservation is released here.
      ticket.release();
    }
  }

  async spawn(request: SpawnPlanRequest, config: ExtensionConfig): Promise<SpawnPlanResult> {
    if (!this.agentConfig)
      throw new PoTeamExpectedError({
        code: 'runtime_unavailable',
        detail: 'Team agent configuration is not loaded yet.',
        retryable: true,
        recovery: 'Retry after the session configuration is ready.',
      });
    const team = await this.agentConfig.current();
    request.signal?.throwIfAborted();
    const tasks = this.resolveTaskList(request);
    if (request.awaitedInline && tasks.some((task) => !task.inlineAgent)) {
      throw new Error('Awaited Team runs require inline agents.');
    }
    const workflowPreferences = readWorkflowPreferences(
      request.environment?.WORKFLOW_RUN_CONFIG ?? this.environment.WORKFLOW_RUN_CONFIG,
    );
    const planningConfig = request.parentSelection?.state?.['mode']?.includes('plan')
      ? team.planningSubagents
      : undefined;
    const planningPreferences: WorkflowPreferences = {
      subagentModel: planningConfig?.model,
      subagentThinking: planningConfig?.thinking,
    };
    const fanout = tasks.length > 1;
    const teamPackageExcludeTools = request.awaitedInline
      ? [...new Set([...(team.excludeTools ?? []), 'exec_cancel', 'subagent', 'intercom'])]
      : team.excludeTools
        ? [...team.excludeTools]
        : undefined;
    const teamPackageModels = team.models;
    const capabilityCeiling = this.policies.resolve();

    // PREFLIGHT - all before any spawn call, so a declared plan that cannot
    // run at all produces one refusal, not a partial fan-out.
    const currentDepth = request.currentDepth ?? resolveCurrentSubagentDepth(this.environment);
    const depthCheck = preflightSubagentDepth(currentDepth, config);
    if (depthCheck.error) {
      throw new PoTeamExpectedError({
        code: ERROR_CODE_UNSUPPORTED_OPERATION,
        detail: depthCheck.error,
        retryable: false,
        recovery: 'Give each child a self-contained task within the Team package policy.',
      });
    }

    const maxTasks = config.parallel?.maxTasks ?? DEFAULT_PARALLEL_MAX_TASKS;
    if (tasks.length > maxTasks) {
      throw new PoTeamExpectedError({
        code: ERROR_CODE_INVALID_REQUEST,
        detail: `Run requested ${tasks.length} tasks, but at most ${maxTasks} may be declared in one call. Concurrency throttles how fast they start, not how many run.`,
        retryable: false,
        recovery:
          'Send at most that many requests in this call and wait for them, or raise parallel.maxTasks in the subagent config. Splitting the same width across extra calls does not raise the live-child ceiling.',
      });
    }

    for (const taskInput of tasks) {
      if (!taskInput.task?.trim()) {
        throw new PoTeamExpectedError({
          code: ERROR_CODE_INVALID_REQUEST,
          detail: `Run request for '${taskInput.agent}' requires a nonblank task.`,
          retryable: false,
          recovery: 'Provide a self-contained nonblank task.',
        });
      }
      if (taskInput.inlineAgent && !taskInput.inlineAgent.systemPrompt.trim()) {
        throw new PoTeamExpectedError({
          code: ERROR_CODE_INVALID_REQUEST,
          detail: `Inline agent '${taskInput.agent}' requires a nonblank system prompt.`,
          retryable: false,
          recovery: 'Provide a focused role for the inline agent.',
        });
      }
    }

    const resolvedAgentCache = new Map<string, ExecutableAgentConfig>();
    const resolvedAgents: ExecutableAgentConfig[] = [];
    for (const taskInput of tasks) {
      const cacheKey = [
        request.agentScope,
        await canonicalizeDiscoveryCwd(this.io, taskInput.cwd ?? request.cwd),
        taskInput.agent,
      ].join('\0');
      let resolved = taskInput.inlineAgent ? undefined : resolvedAgentCache.get(cacheKey);
      if (!resolved) {
        resolved = await this.resolveExecutableAgent(
          taskInput,
          taskInput.cwd ?? request.cwd,
          request.agentScope,
          request.awaitedInline,
        );
        if (!taskInput.inlineAgent) resolvedAgentCache.set(cacheKey, resolved);
      }
      resolvedAgents.push(resolved);
    }
    for (const [index, taskInput] of tasks.entries()) {
      const effectiveContext = resolveEffectiveContext(taskInput, resolvedAgents[index]!);
      const runtime = taskInput.runtime ?? request.runtime ?? resolvedAgents[index]!.runtime ?? PI_RUNTIME_NAME;
      if (effectiveContext === CONTEXT_FORK) {
        if (!isPiRuntime(runtime)) {
          throw new PoTeamExpectedError({
            code: ERROR_CODE_UNSUPPORTED_CONTEXT,
            detail: `Fork context requires ${PI_RUNTIME_REQUIREMENT} for '${taskInput.agent}'.`,
            retryable: false,
            recovery: 'Use a Pi agent for fork context or explicitly request a fresh run.',
          });
        }
        if (!request.parentForkSource) {
          throw new PoTeamExpectedError({
            code: ERROR_CODE_UNSUPPORTED_CONTEXT,
            detail: `Fork context is unavailable for '${taskInput.agent}': ${describeForkFailure(request.parentForkFailure)}.`,
            retryable: false,
            recovery: 'Use an active Pi session with a completed parent turn or explicitly request a fresh run.',
          });
        }
      }
    }

    if (request.preallocatedRunIds && request.preallocatedRunIds.length !== tasks.length) {
      throw new PoTeamExpectedError({
        code: ERROR_CODE_OPERATION_CONFLICT,
        detail: 'The operation journal run-id count does not match the request count.',
        retryable: false,
        recovery: 'Submit the run as a new tool call.',
      });
    }
    const runIds = request.preallocatedRunIds ?? tasks.map(() => this.generateRunId());
    // Minted here because this is the one funnel every spawn path reaches, and
    // because the inline flag and the resolved agent name are both in hand.
    const identities: AgentIdentity[] = [];
    for (const [index, taskInput] of tasks.entries()) {
      identities.push(
        await claimAgentIdentity(this.io, request.sessionScope, {
          warn: (message) => {
            void this.invocation?.runExit(Effect.logWarning(message));
          },
          agent: resolvedAgents[index]!.name,
          inline: taskInput.inlineAgent !== undefined,
          runId: runIds[index]!,
        }),
      );
    }
    const neededTiers = new Set<ModelChoiceTier>();
    const collectTier = (value: string | undefined): void => {
      const parsed = parseModelChoice(value);
      if (parsed?.kind === 'tier') neededTiers.add(parsed.tier);
    };
    collectTier(planningPreferences.subagentModel);
    collectTier(teamPackageModels?.[0]);
    for (const agent of resolvedAgents) collectTier(agent.model);
    let expandedTiers: ResolvedTierChains | undefined;
    if (neededTiers.size > 0) {
      const tierService = request.modelTiers ?? this.modelTiers?.();
      if (tierService) {
        const resolved: Partial<Record<ModelChoiceTier, readonly ModelChoice[]>> = {};
        for (const tier of neededTiers) {
          const choices = await teamTierChoices(tierService, tier);
          if (choices) resolved[tier] = choices;
        }
        expandedTiers = resolved;
      }
    }
    for (const [index, taskInput] of tasks.entries()) {
      const agent = resolvedAgents[index]!;
      const cwd = taskInput.cwd ?? request.cwd;
      await this.validateCwd(cwd);
      const runtime = taskInput.runtime ?? request.runtime ?? agent.runtime ?? PI_RUNTIME_NAME;
      const modelSelection = resolvedModelSelection(
        taskInput,
        agent,
        runtime,
        request.parentModel,
        request.availableModels,
        teamPackageModels,
        workflowPreferences,
        planningPreferences,
        team.thinking,
        request.tierModels,
        expandedTiers,
      );
      if (modelSelection.primaryModel && request.availableModels !== undefined && !modelSelection.model) {
        throw new PoTeamExpectedError({
          code: ERROR_CODE_MODEL_UNAVAILABLE,
          detail: `No authenticated model is available for '${agent.name}'.`,
          retryable: false,
          recovery: 'Authenticate the requested model or choose an available model.',
        });
      }
      if (!isPiRuntime(runtime)) {
        throw new PoTeamExpectedError({
          code: ERROR_CODE_RUNTIME_UNAVAILABLE,
          detail: `External Team runtime '${runtime}' is retired.`,
          retryable: false,
          recovery: `Use ${PI_RUNTIME_REQUIREMENT}.`,
        });
      }
    }
    const concurrency = fanout
      ? (request.concurrency ?? config.parallel?.concurrency ?? DEFAULT_PARALLEL_CONCURRENCY)
      : 1;
    const maxLiveRuns = Math.max(1, config.parallel?.maxLiveRuns ?? DEFAULT_MAX_LIVE_RUNS);
    const admissionTimeoutMs = config.parallel?.admissionTimeoutMs ?? DEFAULT_ADMISSION_TIMEOUT_MS;

    const skillProjectionCache = new Map<string, ChildSkillProjection>();
    const factories = tasks.map(
      (taskInput, childIndex) => () =>
        this.spawnOneChild({
          runId: runIds[childIndex]!,
          awaitedInline: request.awaitedInline,
          silent: request.silent,
          purpose: request.purpose,
          signal: request.signal,
          operationId: request.operationId,
          agentConfig: resolvedAgents[childIndex]!,
          identity: identities[childIndex]!,
          excludeTools: teamPackageExcludeTools,
          teamPackageModels,
          ...(request.tierModels ? { tierModels: request.tierModels } : {}),
          ...(expandedTiers ? { expandedTiers } : {}),
          teamThinking: team.thinking,
          workflowPreferences,
          planningPreferences,
          capabilityCeiling,
          taskInput,
          childIndex,
          fanout,
          fallbackCwd: request.cwd,
          parentSessionId: request.parentSessionId,
          parentForkSource: request.parentForkSource,
          sessionScope: request.sessionScope,
          ...(request.sender ? { sender: request.sender } : {}),
          environment: request.awaitedInline
            ? Object.fromEntries(
                Object.entries(request.environment ?? {}).filter(([key]) => key !== 'WORKFLOW_DECISION_FILE'),
              )
            : (request.environment ?? {}),
          parentSessionFile: request.parentSessionFile,
          maxLiveRuns,
          admissionTimeoutMs,
          handshakeTimeoutMs: config.handshakeTimeoutMs,
          artifacts: request.artifacts,
          artifactDir: config.artifactDir,
          availableModels: request.availableModels,
          parentModel: request.parentModel,
          runtime: request.runtime,
          skillProjectionCache,
        }),
    );

    const settled = await runWithConcurrency(
      factories,
      concurrency,
      this.reportConcurrencyEvent,
      this.invocation,
      request.signal,
    );
    // `spawnOneChild` never rejects (it catches its own spawn failure into
    // an `{error}` outcome), so `runWithConcurrency` never sees a rejection
    // here - this unwrap is defensive, not a real branch.
    const outcomes = settled.map((outcome, index) =>
      outcome.status === 'fulfilled'
        ? outcome.value
        : {
            agent: resolvedAgents[index]!.name,
            identity: identities[index]!.identity,
            inline: identities[index]!.inline,
            task: tasks[index]!.task ?? '',
            childIndex: index,
            error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
          },
    );

    return { outcomes };
  }
}
