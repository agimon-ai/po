import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

export type RunnerExitReason =
  | 'completed'
  | 'failed'
  | 'signaled'
  | 'stopped'
  | 'timed_out'
  | 'launcher_error'
  | 'backend_lost';

export type RunnerTerminationReason =
  | 'timeout'
  | 'user_stop'
  | 'request_cancelled'
  | 'parent_session_cleanup'
  | 'owner_lost'
  | 'external_signal';
export interface RunnerExit {
  reason: RunnerExitReason;
  code: number | null;
  signal: Exclude<import('effect/process').ChildProcess.Signal, 'SIGEMT'> | null;
  terminationReason?: RunnerTerminationReason;
  stopReason?: string;
  finishedAt: string;
}

export interface RunnerView {
  id: string;
  name: string;
  pid: number;
  cwd: string;
  logPath: string;
  state: 'running' | 'completed';
  backend: 'native';
  exit?: RunnerExit;
}

export interface RunnerLaunchInput {
  name: string;
  command: [string];
  cwd: string;
  env?: Record<string, string>;
  wakeOnExit?: boolean;
}

/** The six operations of one session's runner registry. */
export interface RunnerLaunchOperations {
  start(input: RunnerLaunchInput, signal?: AbortSignal): Promise<RunnerView>;
  get(id: string): Promise<RunnerView | undefined>;
  list(): Promise<RunnerView[]>;
  stop(id: string, reason?: string): Promise<RunnerView>;
  logs(id: string, input?: { tail?: number }): Promise<string>;
  onChange(listener: () => void): () => void;
}

/** Session-bound package launches. These runners share normal runner supervision and cleanup. */
export interface PoRunnerLaunchService extends RunnerLaunchOperations {
  /**
   * The same operations against the runners of this session's trusted owner: the workflow run's owner
   * session, or this session itself when there is no workflow. The owner is never a caller argument.
   * Starts never wake the owner's agent. Absent in builds that predate owner routing, so check before use.
   * Missing or other-build owners throw `owner unavailable`; closing owners also refuse calls.
   * Releasing this session stops its pending calls and subscriptions but not the owner or its runners.
   */
  forOwner?(): RunnerLaunchOperations;
}

export const PO_RUNNER_LAUNCH_SERVICE = 'po/runner-launch';
export const PO_RUNNER_LAUNCH_CONTRACT = defineServiceContract<PoRunnerLaunchService>()(PO_RUNNER_LAUNCH_SERVICE, {
  scope: 'session',
  description: 'Launch and manage runner processes on behalf of a session.',
});
