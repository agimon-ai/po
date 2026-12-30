import type { WorkflowHost } from '../workflowHost/type';
import type { WorkflowInvocation } from '../workflowInvocation';

export type WorkflowScriptJson =
  | null
  | boolean
  | number
  | string
  | WorkflowScriptJson[]
  | { [key: string]: WorkflowScriptJson };

/** Static command and arguments are trusted definition data; input is never shell text. */
export interface WorkflowScriptRequest {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly input: WorkflowScriptJson;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
  readonly maxStderrBytes?: number;
}

export interface WorkflowScriptResult {
  readonly exitCode: 0;
  readonly output: WorkflowScriptJson;
  /** Bounded diagnostics, not automatically logged or included in errors. */
  readonly stderr: string;
}

export interface WorkflowScriptRuntime {
  readonly workflowHost: Pick<WorkflowHost, 'spawn' | 'signal' | 'platform'>;
  readonly invocation?: WorkflowInvocation;
}
