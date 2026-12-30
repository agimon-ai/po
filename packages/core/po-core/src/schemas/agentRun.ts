import { defineServiceContract } from './serverScope';

export const PO_AGENT_RUN_SERVICE = 'po/agent-run';

/** One unattended child session: the task plus the selection it opens with. Unset fields inherit host defaults. */
export interface PoAgentRunInput {
  readonly task: string;
  readonly systemPrompt?: string;
  readonly preset?: string;
  readonly modes?: readonly string[];
  /** `null` opens the child with no profile; unset keeps the host default. */
  readonly profile?: string | null;
  readonly domains?: readonly string[];
  readonly model?: string;
  readonly thinking?: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export type PoAgentRunStatus = 'completed' | 'failed' | 'stopped';

export interface PoAgentRunResult {
  /** Absent when the child session never started. */
  readonly sessionId?: string;
  readonly status: PoAgentRunStatus;
  /** The child's final assistant text; empty unless completed. */
  readonly output: string;
  readonly error?: string;
}

export interface PoAgentRunOptions {
  /** Trusted workflow requirement. Never grants either tool. */
  readonly requireCodeMode?: boolean;
  readonly signal?: AbortSignal;
  /** Called once the child session exists, before the task is sent, with a hash of the parsed input. */
  readonly onStarted?: (sessionId: string, promptHash: string) => void;
}

/**
 * Session-scoped. Starts an unattended child session of the owning session, waits for its final reply and
 * releases it. Throws only for invalid input; once a child starts, failures come back as a result.
 */
export interface PoAgentRunService {
  run(input: unknown, options?: PoAgentRunOptions): Promise<PoAgentRunResult>;
}

export const PO_AGENT_RUN_CONTRACT = defineServiceContract<PoAgentRunService>()(PO_AGENT_RUN_SERVICE, {
  scope: 'session',
  description: 'Run a task in an unattended child session with its own preset, modes, profile and domains.',
});
