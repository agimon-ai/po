import type { Path } from 'effect';

import type { InlineAgent } from '../../schemas/subagentTool';
import type { SubagentCapabilityCeiling } from '../../schemas/team/capabilityCeiling';
import type { ActivityState, ArtifactDirPreference } from '../../types';
/** Native run status and historical artifact paths. External execution is retired. */
import { scopeRunsDir, type SessionScope, type TempRootOptions } from '../sessionPaths';

export interface StatusWithRecentEntries {
  recentTools?: unknown[];
  recentOutput?: unknown[];
}

export const SYSTEM_PROMPT_FILE_NAME = 'system-prompt.md';

/**
 * `state`/`steps`/`parallelGroups`/`chainStepCount`/`workflowGraph`/
 * `pendingAppends` are declared as optional-and-widened, rather than a
 * runner-owned status type, so this SAME status shape is what
 * `chain-append.ts`'s `applyChainAppendRequest` (which expects
 * `AppendableChainStatus`, an object with exactly these optional fields) can
 * mutate directly - one status type for the whole spawn-through-finalize
 * lifecycle, not a parent-side one and a child-side one that have to be kept
 * in sync by hand.
 */
export interface AsyncRunStatus extends StatusWithRecentEntries {
  /** Version 1 is emitted by current writers; absent is accepted only by the compatibility reader. */
  version?: 1;
  runId: string;
  operationId?: string;
  agent: string;
  /** Original task text of the run. */
  task?: string;
  cwd?: string;
  /** Resolved model selected for this run, when one was requested. */
  model?: string;
  /** One-shot agent definition required to restore an inline agent. */
  inlineAgent?: InlineAgent;
  state: 'queued' | 'running' | 'complete' | 'completed' | 'failed' | 'paused' | 'stopped';
  startedAt: number;
  lastUpdate: number;
  endedAt?: number;
  /** This run's position among its fan-out siblings, when it has any. Absent for a standalone run. */
  fanoutIndex?: number;
  /** Bridge-owned runs are consumed internally and never rendered as generic completion chat. */
  internal?: boolean;
  /** Which runtime executes this run. Absent means the default in-process `pi` path. */
  runtime?: string;
  activityState?: ActivityState;
  attentionReason?: string;
  error?: string;
  /**
   * Set once, at finalize, by `RunnerReporting.mutateTerminalStatus` - the
   * SAME value it puts in the terminal result file, truncated to a bounded
   * length (see that module's header for why). Lets a caller (chain mode,
   * in particular) learn a completed run's own summary through the status
   * file it already reads to learn the run finished, rather than needing a
   * second read of a claimed, single-consumer result file.
   */
  summary?: string;
  /**
   * This run's own Pi session transcript path, written during child bootstrap
   * and retained by `RunnerReporting.mutateTerminalStatus` at finalize. See
   * that module's header for where the value comes from and why it is bounded
   * by omission, not truncation. Absent for a run that either never reported
   * a session file (headless, no persisted transcript) or reported one too
   * long to trust. This is what `action='resume'` reads to know which
   * transcript a later revival should reopen.
   */
  sessionFile?: string;
  /** Child-owned Pi SDK event transcript consumed by the fleet detail pane. */
  transcriptPath?: string;
  /**
   * Sidecar holding this run's effective system prompt, and the resolved tool
   * plan it launched with. Recorded at spawn purely so the fleet inspector can
   * show what an agent was actually told: the launch config that carried them
   * is deleted as soon as the child handshakes, and the agent definition on
   * disk can change while a run is still going.
   *
   * All absent for a non-`pi` runtime, which has no SDK launch settings, and
   * for any run started before this was recorded.
   */
  systemPromptPath?: string;
  systemPromptMode?: 'append' | 'replace';
  /** Effective tool allowlist. Absent means "whatever the child defaults to". */
  tools?: string[];
  excludeTools?: string[];
  noTools?: boolean;
  /** Cumulative tokens observed from finalized child messages. */
  tokens?: number;
  /** Cumulative cost observed from finalized child messages. */
  cost?: number;
  /** Most recently started child tool. */
  currentTool?: string;
  /** Number of child tool executions observed so far. */
  toolCount?: number;
}

export interface ExternalLaunchSettings {
  model?: string;
  capabilityCeiling?: SubagentCapabilityCeiling;
  sessionFile?: string;
  parentSessionId?: string;
}

export interface AsyncSubagentSpawnInput {
  runId: string;
  operationId?: string;
  agent: string;
  /** One-shot agent definition retained only for explicit suspension restore. */
  inlineAgent?: InlineAgent;
  task: string;
  cwd: string;
  /** Immutable environment admitted to the owning session. */
  environment: Readonly<Record<string, string | undefined>>;
  /** Persisted parent transcript used to place child artifacts beside the parent session. */
  parentSessionFile?: string;
  /** This spawn's position among its siblings. 0 for a standalone (non-fan-out) run. */
  childIndex: number;
  /** Whether this spawn is one of several children under a fan-out parent. */
  fanout: boolean;
  /** External CLI model and capability constraints. */
  piArgs: ExternalLaunchSettings;
  /** False disables the child event transcript. Defaults to enabled. */
  artifacts?: boolean;
  /** Suppress persistence of sensitive task text in status.json. */
  sensitiveTask?: boolean;
  /** Bridge-owned runs are consumed internally rather than rendered as generic chat. */
  internal?: boolean;
  /** Artifact root policy inherited from the parent Po Team config. */
  artifactDir?: ArtifactDirPreference;
  handshakeTimeoutMs?: number;
  /**
   * Which runtime executes this run. Defaults to the in-process Pi SDK path.
   * Legacy callers are refused here; native launches use the child-session service.
   */
  runtime?: string;
  /** Session-owned filesystem root for this child run. */
  sessionScope: SessionScope;
}

export interface AsyncSubagentSpawnResult {
  runId: string;
  pid: number;
}

export type AsyncSubagentSpawnerContract = {
  /** Spawn one child and return once it has confirmed it started. Throws on any failure to reach that point. */
  spawn(input: AsyncSubagentSpawnInput): Promise<AsyncSubagentSpawnResult>;
};

/** `runs/<runId>` under the explicit session scope. */
export function runDirFor(path: Path.Path, scope: SessionScope, runId: string, options: TempRootOptions): string {
  return path.join(scopeRunsDir(path, scope, options), runId);
}

/** Where `spawn()` records this run's effective system prompt. See `SYSTEM_PROMPT_FILE_NAME`. */
export function systemPromptPathFor(
  path: Path.Path,
  scope: SessionScope,
  runId: string,
  options: TempRootOptions,
): string {
  return path.join(runDirFor(path, scope, runId, options), SYSTEM_PROMPT_FILE_NAME);
}
