import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { Shell } from '@agimon-ai/po-core/platform';
import type { PoShellVariables, PoSupervisedShell } from '@agimon-ai/po-core/shell';
import type { Effect } from 'effect';

export interface ShellNamespaceOptions {
  readonly run: <A, E>(program: Effect.Effect<A, E>) => Promise<A>;
  readonly context: Pick<PoHeadlessExecutionContext, 'sessionId' | 'cwd' | 'environment'>;
  readonly variables?: () => PoShellVariables | undefined;
  readonly hasSupervised?: () => boolean;
  readonly hasShell?: () => boolean;
  readonly supervised?: () => PoSupervisedShell | undefined;
  readonly shell: () => Shell | undefined;
  readonly bashActive?: (callerToolNames?: readonly string[]) => boolean;
}

export interface ShellBashRequest {
  command: string;
  timeoutMs?: number;
  expectedExitCode?: number;
}

export interface ShellBashResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  runnerId?: string;
  logPath?: string;
  truncated?: boolean;
  /** Set when the command ran past timeoutMs and was stopped. stdout and stderr hold the output captured until then. */
  timedOut?: true;
}
