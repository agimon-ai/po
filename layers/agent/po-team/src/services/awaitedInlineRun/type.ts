import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { TeamInlineRunEvent } from '@agimon-ai/po-session/delegation';

import type { ExtensionConfig } from '../config';
import type { NativeRunCoordinator } from '../nativeRunCoordinator';
import type { TeamInvocation } from '../runWithConcurrency';
import type { SpawnPlannerContract } from '../spawnPlan';

export interface AwaitedInlineInput {
  /** Required for a new run; absent when resuming, which keeps the run's own prompt. */
  systemPrompt?: string;
  /** A finished awaited run to continue on its own conversation, instead of starting a new one. */
  resumeRunId?: string;
  task: string;
  model?: string;
  timeoutMs?: number;
}

export interface AwaitedInlineResult {
  runId?: string;
  status: 'completed' | 'failed' | 'stopped';
  output: string;
  error?: string;
}

/** One finished `team.run` leg, as handed to `recordResult`. */
export interface AwaitedInlineRecord {
  runId: string;
  invocationId: string;
  status: AwaitedInlineResult['status'];
  task: string;
  output: string;
  error?: string;
  resumed: boolean;
}

export interface AwaitedInlineOptions {
  sha256Hex?: (text: string) => Promise<string>;
  warn?: (message: string) => void;
  execution: PoHeadlessExecutionContext;
  planner: SpawnPlannerContract;
  coordinator: NativeRunCoordinator;
  config: ExtensionConfig;
  /** Synchronous observation preserves the caller's async context. Listener failures do not affect child ownership. */
  emit?: (event: TeamInlineRunEvent) => void;
  /**
   * Durably record each finished leg for history, keyed by run and a fresh per-call invocation ID so resumed legs
   * never collide. Awaited before the call returns; a failure is reported through `warn` and never fails the run.
   */
  recordResult?(entry: AwaitedInlineRecord): Promise<void>;
  /** The run an earlier execution of the calling workflow step started for `promptHash`, asked in the caller's context. */
  previousRun?: (sessionId: string, promptHash: string) => string | undefined;
  readonly invocation?: TeamInvocation;
}
