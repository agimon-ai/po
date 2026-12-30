import type { PoShellEnvironmentBinding } from '@agimon-ai/po-core/shell';

import type { RunnerBackend, RunnerExitReason, RunnerState, RunnerTerminationReason } from './runnerRegistry';

/**
 * Runner run view types shared by this package's hub channel and its web
 * plugin. The shape is the per-runner metadata record this package's own
 * registry writes, minus node-only types, so the cockpit bundle can carry it;
 * the cockpit renders them as 'runner_runs' channel payloads.
 */

export interface RunnerRunExitView {
  reason: RunnerExitReason;
  code: number | null;
  /** The signal name, when the process was signaled. */
  signal: string | null;
  terminationReason?: RunnerTerminationReason;
  stopReason?: string;
  /** ISO 8601, from the record. */
  finishedAt: string;
}

/** One runner of a session: a supervised command, retained after it exits. */
export interface RunnerRunView {
  id: string;
  name: string;
  pid: number;
  command: string;
  cwd: string;
  interactive: boolean;
  backend: RunnerBackend;
  state: RunnerState;
  /** True once the run outlived its bash call and became a background runner. */
  promoted: boolean;
  /** ISO 8601, from the record. */
  startedAt: string;
  /** Absolute path to the run's full log, which is far larger than any tail the cockpit shows. */
  logPath: string;
  /** Non-secret selection token active when this runner was launched. */
  environmentBinding?: PoShellEnvironmentBinding;
  exit?: RunnerRunExitView;
}

/** A Bash sequence waiting for host capacity, before its current stage has a PID. */
export interface QueuedSequenceView {
  id: string;
  name: string;
  queuedAt: string;
  stageIndex: number;
}
/** Which part of a start went wrong, so the bar can mark the folder or the command without reading the message. */
export type RunnerStartFailureCode = 'folder_missing' | 'start_failed';

/** A start the runners panel or `/runners start` asked for that did not happen. */
export interface RunnerStartFailureView {
  code?: RunnerStartFailureCode;
  /** New for every failure, so a panel can tell a fresh one from one it already saw. */
  id: string;
  message: string;
}

/** A Stop that did not take, so the run's Stop button can say so and offer a retry. */
export interface RunnerStopFailureView {
  /** New for every failure, so a retried Stop is not undone by an old one. */
  id: string;
  runId: string;
  message: string;
}

/** The runners panel's command bar, on the web and on the phone. */
export interface RunnerCommandBarProps {
  command: string;
  onCommandChange: (command: string) => void;
  /** Where it runs. Empty is the session's own directory. */
  cwd: string;
  onCwdChange: (cwd: string) => void;
  /** The session's directory, once the runners channel has said it. */
  sessionDirectory?: string;
  /** The directories the session's runners already run in. */
  folders: readonly string[];
  /** Why the last start did not happen, such as a folder that does not exist. */
  problem?: string;
  /** What `problem` is about: the folder, or otherwise the command. */
  problemCode?: RunnerStartFailureCode;
  /** A launch was sent and has not shown up yet: Run waits instead of starting a second one. */
  pending?: boolean;
  onLaunch: () => void;
  /** Stories open the folder picker without a click. */
  defaultFolderOpen?: boolean;
}
