import type { z } from 'zod';

import type { requestSchema, resultSchema, snapshotSchema } from '../../schemas/lintExecution';

export type LintSnapshot = z.infer<typeof snapshotSchema>;
type Request = z.infer<typeof requestSchema>;
export type LintProjectJob = Extract<LintSnapshot, { tier: 'project' }> &
  Request & {
    operation: 'lint-plugin';
    timeoutMs: number;
    maxOutputBytes: number;
  };

/** Session-bound host authority. Resolve every file against an authorized immutable snapshot,
 * reject escapes and unsupported config, and include all rule versions in rulesHash.
 * Only the isolated supervisor may attest completion of every requested check. */
export interface LintExecution {
  snapshot(request: Request, signal: AbortSignal): Promise<LintSnapshot>;
  execute?(job: LintProjectJob, signal: AbortSignal): Promise<z.infer<typeof resultSchema>>;
}
