import type { ReviewAttemptBudget } from '@agimon-ai/po-core/review';

/** Trusted definition and intersection of the run and KPI window, in milliseconds. */
export interface EvidenceInput {
  readonly objective: string;
  readonly checks: readonly string[];
  readonly action?: string;
  readonly note?: string;
  readonly completion?: { run: string; approvedDigest?: string };
  readonly since: number;
  readonly until: number;
  readonly citations: readonly string[];
}
/** Canonical call IDs, never result aliases. Recheck all before committing credit. */
export type EvidenceResult =
  | { ok: true; references: string[] }
  | {
      ok: false;
      feedback: string;
      unavailable?: true;
      rejection?: { digest: string; text: string; budget?: ReviewAttemptBudget };
    };
