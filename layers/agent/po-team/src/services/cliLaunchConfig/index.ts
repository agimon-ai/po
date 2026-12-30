/**
 * The bounded launch contract the parent sends to an external CLI child over
 * Node process IPC. It stays separate from the child entry point so the parent
 * can validate and send it without importing executable module side effects.
 */

export interface CliLaunchConfig {
  runId: string;
  operationId?: string;
  agent: string;
  task: string;
  sensitiveTask?: boolean;
  /** Which configured runtime this is, for the result record and error text. */
  runtime: string;
  command: string;
  args: string[];
  cwd: string;
  /** Extra environment for the child. The trusted profile supplies an allowlist, not inherited process.env. */
  env: Record<string, string>;
  /** Suppress generic completion chat for bridge-owned runs. */
  internal?: boolean;
  /** Where the terminal result lands, in this run's own session scope. */
  resultPath: string;
}
