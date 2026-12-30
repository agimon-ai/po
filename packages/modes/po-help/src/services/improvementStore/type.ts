import type { PoImprovementProposal } from '@agimon-ai/po-core/help';

import type { SelfImproveOperation } from '../selfImproveNamespace/type';

/** The file's bytes before an approved change, kept so a rollback restores them exactly. */
export interface ImprovementSnapshot {
  readonly exists: boolean;
  readonly content?: string;
}

export interface ImprovementRow {
  readonly proposal: PoImprovementProposal;
  readonly snapshot?: ImprovementSnapshot;
}

export interface ImprovementStore {
  readonly operations?: {
    save(sessionId: string, operation: SelfImproveOperation): Promise<void>;
    get(sessionId: string, operationId: string): Promise<SelfImproveOperation | undefined>;
    /** Most recently saved first, including outstanding queued operations. */
    list(sessionId: string): Promise<SelfImproveOperation[]>;
  };
  /** Inserts or replaces one proposal, then forgets the oldest past the retention cap. */
  save(proposal: PoImprovementProposal, snapshot?: ImprovementSnapshot): Promise<void>;
  get(proposalId: string): Promise<ImprovementRow | undefined>;
  /** Newest first. */
  list(options?: { readonly limit?: number; readonly sessionId?: string }): Promise<PoImprovementProposal[]>;
}
