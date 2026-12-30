import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';

import type { TrackedAsyncJobsContract, TrackedAsyncJob } from '../asyncJobTracker';
import type { AwaitedInlineResult } from '../awaitedInlineRun/type';
import type { NativeTeamRuntime } from '../nativeTeamChannel';

export interface TeamNamespaceOptions {
  sessionId: string;
  channel: NativeTeamRuntime;
  jobs: Pick<TrackedAsyncJobsContract, 'list'>;
  readonly signal?: AbortSignal;
  assertAvailable(): void;
  run?(input: unknown, signal: AbortSignal): Promise<AwaitedInlineResult>;
  /** Runs the session's `subagent` or `intercom` tool, so code mode reuses their implementation and checks. */
  callTool?(
    name: 'subagent' | 'intercom',
    params: Record<string, unknown>,
    operationId: string,
    signal: AbortSignal,
  ): Promise<PoHeadlessToolResult>;
}

export type TeamRun = Pick<
  TrackedAsyncJob,
  | 'runId'
  | 'agent'
  | 'identity'
  | 'status'
  | 'startedAt'
  | 'updatedAt'
  | 'runtime'
  | 'native'
  | 'summary'
  | 'error'
  | 'tokens'
  | 'cost'
  | 'toolCount'
>;
