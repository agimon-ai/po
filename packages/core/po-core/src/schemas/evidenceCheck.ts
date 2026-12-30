import { defineServiceContract } from './serverScope';

export const PO_EVIDENCE_CHECK_SERVICE = 'po/evidence-check';

/** One statement to prove from tool results this session already has. Times are in milliseconds. */
export interface PoEvidenceCheckRequest {
  readonly statement: string;
  readonly checks: readonly string[];
  readonly since: number;
  readonly until: number;
  /** Tool call or tool result IDs. */
  readonly citations: readonly string[];
}

/** An unavailable check proves nothing and refutes nothing. */
export type PoEvidenceCheckResult =
  /** Canonical tool call IDs, whichever alias was cited. */
  | { readonly state: 'proved'; readonly references: readonly string[] }
  | { readonly state: 'refused'; readonly feedback: string }
  | { readonly state: 'unavailable' };

export interface PoEvidenceCheckService {
  /** False while no reviewer runs. Every check is then unavailable, so readers can say so before anyone tries. */
  ready(): boolean;
  check(request: PoEvidenceCheckRequest, signal: AbortSignal): Promise<PoEvidenceCheckResult>;
}

export const PO_EVIDENCE_CHECK_CONTRACT = defineServiceContract<PoEvidenceCheckService>()(PO_EVIDENCE_CHECK_SERVICE, {
  scope: 'session',
  description: 'Check a statement against tool results of this session with a strict independent review.',
});
