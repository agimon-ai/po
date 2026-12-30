import type { RunnerLaunchOperations } from '@agimon-ai/po-session/runnerLaunch';

import type { IClock } from '../../types/clock';
import type { IRunnerPaths } from '../runnerPaths/type';
import type { ProcessRegistryPort } from '../runnerRegistry';

/** One session the host keeps house for. */
export interface RunnerHostSession {
  readonly sessionId: string;
  readonly paths: IRunnerPaths;
  /** How long this session's store keeps completed runner history. */
  readonly historyTtlMs: number;
  /** Reconciles this session's runners, publishes their state, and wakes the agent for finished ones. */
  refresh(): Promise<void>;
  /** Reclaims runners whose owning process is gone, in every session the registry knows. */
  reclaimOrphans(): Promise<void>;
}

export interface RunnerHostOptions {
  /** Borrowed host grant. Sessions must never dispose it. */
  readonly processRegistry: ProcessRegistryPort | undefined;
  readonly clock: IClock;
  /** Pause between two passes that refresh every session's runners. */
  readonly statusPollMs: number;
  /** Pause between two history sweeps. */
  readonly historySweepMs: number;
  readonly onWarning: (message: string) => void;
}

/**
 * What every session running one po-runner build in one hub shares: the process registry
 * connection, one loop that refreshes each session's runners in turn, and one history sweep per
 * runner store, instead of a connection and two timers per session.
 */
export interface RunnerHost {
  /** Host grant shared by attached sessions. */
  readonly processRegistry: ProcessRegistryPort | undefined;
  /** Keeps house for `session` until the returned detach. */
  attach(session: RunnerHostSession): () => void;
  /**
   * Makes `launch`, a session's own local launch handle and never a routed one, the owner other sessions
   * of this host reach by `sessionId`. A later registration for the same session replaces it. The returned
   * unregister removes only this registration. Throws once the host is disposed.
   */
  registerOwner(sessionId: string, launch: RunnerLaunchOperations): () => void;
  /** The launch handle currently registered for `sessionId`, if any. Resolve it on every call, never keep it. */
  getOwner(sessionId: string): RunnerLaunchOperations | undefined;
  dispose(): Promise<void>;
}
