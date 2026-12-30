import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';

export interface RunnerSequenceStage {
  index: number;
  command: string;
  state: 'pending' | 'queued' | 'starting' | 'running' | 'completed' | 'failed' | 'cancelled' | 'denied';
  queuedAt?: string;
  queuedBuckets?: readonly string[];
  id?: string;
  logPath?: string;
  exitCode?: number | null;
}

/** An aggregate is not a process: only its stages have process registry entries. */
export interface RunnerSequenceRecord {
  id: string;
  sessionId: string;
  owner: string;
  name: string;
  state: 'running' | 'completed';
  outcome?: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'denied' | 'timed_out' | 'finalization_failed';
  promoted: boolean;
  notify: boolean;
  notificationPending: boolean;
  createdAt: string;
  stages: RunnerSequenceStage[];
  /** Public report after the host's result policy, never raw captured output. */
  result?: PoHeadlessToolResult;
}
