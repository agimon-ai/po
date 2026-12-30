import type { Shell } from '@agimon-ai/po-core/platform';
import type { PoShellVariables } from '@agimon-ai/po-core/shell';

import type { RunnerRunView } from '../../types/webRunners';

export interface EdgeRunnerRecord {
  run: RunnerRunView;
  /** Ends the command while it runs, as the panel's stop does. */
  stop(): void;
  output: string;
  truncated: boolean;
  /** Bytes discarded from the bounded tail, for followers resuming after truncation. */
  droppedBytes: number;
}

export interface EdgeRunnerSession {
  history?: Promise<void>;
  available: boolean;
  runs: Map<string, EdgeRunnerRecord>;
  publish(): void;
  /** Told once a run has ended, with its final output. */
  finished?(record: EdgeRunnerRecord): Promise<void>;
}

export interface EdgeBashOptions {
  readonly variables?: () => PoShellVariables | undefined;
  readonly runners?: EdgeRunnerSession;
  /** The session's `po/shell`, read on each call because the host may bind it after the tool registers. */
  readonly shell: () => Shell | undefined;
  /** Aborts every call once the session's runner root stops. */
  readonly signal: AbortSignal;
}
