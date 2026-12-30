import type { PoShellEnvironmentBinding } from '@agimon-ai/po-core/shell';
import type { RunnerExit, RunnerExitReason, RunnerTerminationReason } from '@agimon-ai/po-session/runnerLaunch';

import type { ProcessSignal } from './spawner';

export type { RunnerExit, RunnerExitReason, RunnerTerminationReason } from '@agimon-ai/po-session/runnerLaunch';

export type RunnerBackend = 'rmux' | 'tmux' | 'native';
export type RunnerState = 'running' | 'completed';
export type RunnerTerminationIntent = {
  reason: 'stopped' | 'timed_out';
  terminationReason: Exclude<RunnerTerminationReason, 'external_signal'>;
  stopReason?: string;
};

/** A command this extension supervises, retained after completion for CLI access. */
export interface RunnerRecord {
  processLease?: { leaseId: string; generation: number };
  id: string;
  name: string;
  /** Process group leader, the pid signals are sent to. */
  pid: number;
  command: string;
  cwd: string;
  logPath: string;
  interactive: boolean;
  sessionId: string;
  /** Root Pi session shared by the process tree. Ownership remains with sessionId. */
  rootSessionId?: string;
  startedAt: string;
  state: RunnerState;
  promoted: boolean;
  /** True until the session admits the exit message. Absent on legacy promotions. */
  wakePending?: boolean;
  backend: RunnerBackend;
  backendTarget?: string;
  /** Non-secret selection token active when this runner was launched. */
  environmentBinding?: PoShellEnvironmentBinding;
  exit?: RunnerExit;
  /** Persisted before sending a stop signal so other observers retain the caller's intent. */
  terminationIntent?: RunnerTerminationIntent;
  /** pid of the pi process that launched it, for orphan detection. */
  hostPid: number;
}

export interface RegisterRunnerInput {
  id: string;
  name: string;
  pid: number;
  command: string;
  cwd: string;
  logPath: string;
  interactive: boolean;
  sessionId: string;
  backend: RunnerBackend;
  backendTarget?: string;
  /** Non-secret selection token active when this runner was launched. */
  environmentBinding?: PoShellEnvironmentBinding;
}

export interface CompleteRunnerInput {
  reason: RunnerExitReason;
  code: number | null;
  signal: ProcessSignal | null;
  terminationReason?: RunnerTerminationReason;
  stopReason?: string;
}

/** Worktree-scoped active registry with session-scoped retained history. */
export interface IRunnerRegistry {
  register(input: RegisterRunnerInput): Promise<RunnerRecord>;
  list(): Promise<RunnerRecord[]>;
  /** Active records started by one session, used for scoped bulk stop and shutdown. */
  listBySession(sessionId: string): Promise<RunnerRecord[]>;
  /** Active records visible to every descendant of one root Pi session. */
  listByRootSession(rootSessionId: string): Promise<RunnerRecord[]>;
  /** Active and recently completed records retained for one session. */
  listAll(sessionId?: string): Promise<RunnerRecord[]>;
  get(id: string, sessionId?: string): Promise<RunnerRecord | undefined>;
  markPromoted(id: string, wakePending?: boolean): Promise<RunnerRecord | undefined>;
  acknowledgeWake?(id: string, sessionId: string): Promise<void>;
  requestTermination(
    id: string,
    intent: RunnerTerminationIntent | undefined,
    sessionId?: string,
  ): Promise<RunnerRecord | undefined>;
  complete(id: string, outcome: CompleteRunnerInput, sessionId?: string): Promise<RunnerRecord | undefined>;
  /** Removes the active process entry while retaining run metadata. */
  release(id: string, sessionId?: string): Promise<void>;
  /** Marks entries whose process is gone as lost. Returns their ids. */
  pruneDead(): Promise<string[]>;
  processAlive?(record: RunnerRecord): Promise<boolean>;
  stopLeasedProcess?(record: RunnerRecord): Promise<boolean>;
  /** Notifies in-process consumers after this session's registry changes. */
  subscribe(listener: () => void, sessionId: string): () => void;
  drain?(): Promise<void>;
  close(): void;
}
