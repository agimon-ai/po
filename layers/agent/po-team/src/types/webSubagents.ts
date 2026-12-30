import type { ChildGuidanceSendOutcome, ChildStopOutcome, TransientTab } from '@agimon-ai/po-core/web';

/**
 * Subagent run view types shared by this package's hub channel and its web
 * plugin. The shapes mirror the per-run status files this package's own
 * runtime writes; the cockpit renders them as 'subagent_runs' channel
 * payloads.
 */

export interface ChildRunSummary {
  runId: string;
  agent?: string;
  state?: 'completed' | 'failed' | 'stopped';
}

/** Coarse run state the cockpit renders; rawState keeps po-team's exact word. */
export type SubagentRunState = 'queued' | 'running' | 'done' | 'failed' | 'stopped';

/**
 * One subagent run of a session, read from po-team's per-run status file.
 */
export interface SubagentRun {
  runId: string;
  agent: string;
  /** Optional run details. Missing values mean the runtime did not report them. */
  agentDescription?: string;
  agentFilePath?: string;
  /**
   * Generated addressable identity, for example `alan-reviewer-3`.
   *
   * Additive and optional: a run projected before identities existed, and any
   * run whose claim could not be written, still arrives without one.
   */
  identity?: string;
  /** True when this run came from a one-shot inline agent definition. */
  inline?: boolean;
  purpose?: 'background-review';
  state: SubagentRunState;
  rawState: string;
  /** The delegation prompt the main agent gave this run. */
  task: string;
  /** A preview only. Read the full run through the owning session API. */
  hasDetail?: boolean;
  /** The delegation prompt was intentionally omitted because it is sensitive. */
  promptWithheld?: boolean;
  /** A po-task binding, when the delegation named one; wins over task in the card. */
  taskRef?: string;
  model?: string;
  /** `configured` identifies a model choice not yet confirmed by the runtime. */
  modelSource?: string;
  thinking?: string;
  /** Explicit false disables guidance for runtimes that do not support it. */
  canSteer?: boolean;
  cwd: string;
  /** Epoch milliseconds, as po-team writes them. */
  startedAt: number;
  endedAt?: number;
  lastUpdate: number;
  /** Live one-liner of what the run is doing right now. */
  currentTool?: string;
  toolCount?: number;
  tokens?: number;
  cost?: number;
  /** Final report, present once the run finished. */
  summary?: string;
  /** Failure reason, present when the run failed. */
  error?: string;
  /** Recent output lines, oldest first, capped. */
  tail: string[];
}

export interface RunPage {
  runs: SubagentRun[];
  next?: number;
}

export const SUBAGENT_RUNS_TYPE = 'subagent_runs';

/** How the runtime answered one steer: delivered, refused by the run, or not yet acknowledged. */
export interface SubagentSteerResult {
  state: 'delivered' | 'failed' | 'pending';
  message: string;
}
/** Where an agent definition came from; the catalog groups by it, nearest first. */
export type SubagentCatalogSource = 'project' | 'user' | 'plugin';

/** One launchable agent, as the catalog lists it. */
export interface SubagentCatalogAgent {
  name: string;
  source: SubagentCatalogSource;
  /** The package that staged a plugin agent. */
  packageName?: string;
  description: string;
  /** The model the definition pins; absent means the runtime's default. */
  model?: string;
  fallbackModels: string[];
  /** Empty means the definition does not narrow the tool set. */
  tools: string[];
  skills: string[];
  extensions: string[];
  defaultContext: 'fresh' | 'fork';
  filePath: string;
}

/** The 'subagent_catalog' channel payload: the agents a session's directory can launch. */
export interface SubagentCatalogPayload {
  cwd: string;
  agents: SubagentCatalogAgent[];
  /** Model specs the active team package offers, for the launch dialog's picker. */
  models: string[];
  /** Why the list may be incomplete, when discovery failed. */
  warning?: string;
}

export const SUBAGENT_CATALOG_TYPE = 'subagent_catalog';

export interface TaskRunTarget {
  sessionId: string;
  runId?: string;
  identity?: string;
  anchor?: { eventId?: string; kind: 'live' | 'result' | 'failure' };
  returnTab?: TransientTab;
  taskContext?: { taskRef: string; title: string; followUpDraft: string };
}
export type RunResolution =
  | { state: 'available'; tab: TransientTab; section?: 'live' | 'result' | 'failure' }
  | { state: 'missing' | 'unavailable' };

/** The `subagents.open-run` slot data: opens a listed run's conversation for another plugin. */
export interface SubagentOpenRunAction {
  version: 1;
  /** The thread tab of the session's run with this identity, or undefined when no such run is listed. */
  resolveRun?(target: TaskRunTarget, signal: AbortSignal): Promise<RunResolution>;
  createTab(input: { sessionId: string; identity: string }): TransientTab | undefined;
}

export function parseSubagentOpenRunAction(input: unknown): SubagentOpenRunAction | null {
  if (typeof input !== 'object' || input === null) return null;
  const candidate = input as Partial<SubagentOpenRunAction>;
  return candidate.version === 1 &&
    typeof candidate.createTab === 'function' &&
    (candidate.resolveRun === undefined || typeof candidate.resolveRun === 'function')
    ? (candidate as SubagentOpenRunAction)
    : null;
}

/**
 * The `subagents.run-control` slot data: steer or stop a listed run by its
 * identity, over the same Team API the Agents panel uses, for another plugin.
 */
export interface SubagentRunControlAction {
  version: 1;
  /** The host's delivery state, or undefined when the session lists no live run with this identity. */
  steer(input: { sessionId: string; identity: string; message: string }): Promise<SubagentSteerResult | undefined>;
  /** True once the host accepted the stop; false when no live run has this identity. */
  stop(input: { sessionId: string; identity: string }): Promise<boolean>;
}

export function parseSubagentRunControlAction(input: unknown): SubagentRunControlAction | null {
  if (typeof input !== 'object' || input === null) return null;
  const candidate = input as Partial<SubagentRunControlAction>;
  return candidate.version === 1 && typeof candidate.steer === 'function' && typeof candidate.stop === 'function'
    ? (candidate as SubagentRunControlAction)
    : null;
}

export type RunLookup = { sessionId: string; identity?: string; runId?: string };
export type RunTarget = RunLookup & { runId: string; label: string; canSteer: boolean };
export interface RunControlV2 {
  version: 2;
  resolveTarget(input: RunLookup): RunTarget | undefined;
  steerWithOutcome(
    input: RunTarget & { message: string; canInteract: () => boolean },
  ): Promise<ChildGuidanceSendOutcome>;
  stopWithOutcome(input: RunTarget & { canInteract: () => boolean }): Promise<ChildStopOutcome>;
}
export function parseV2(input: unknown): RunControlV2 | null {
  if (!input || typeof input !== 'object') return null;
  const action = input as Partial<RunControlV2>;
  return action.version === 2 &&
    typeof action.resolveTarget === 'function' &&
    typeof action.steerWithOutcome === 'function' &&
    typeof action.stopWithOutcome === 'function'
    ? (action as RunControlV2)
    : null;
}
