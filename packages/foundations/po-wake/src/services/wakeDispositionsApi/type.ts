import type { PoSessionStarter } from '@agimon-ai/po-core/packageApi';

import type { WakeOwner } from '../wakeDeadlines/type';
import type { WakeOpportunityStore } from '../wakeOpportunityStore/type';

export type WakeDispositionStoreHandle = Pick<WakeOpportunityStore, 'dismiss' | 'snooze'>;

export interface WakeDispositionCallerContext {
  readonly request: Request;
  readonly admittedMember?: PoSessionStarter;
  readonly startedBy?: PoSessionStarter;
}

export interface WakeDispositionsApiOptions {
  /** Host-bound session identity. Never read from request body or query params. */
  readonly owner?: WakeOwner;
  /** Host-recorded session starter (`PoApiContext.startedBy`), when attributed. */
  readonly startedBy?: PoSessionStarter;
  /** Returns the host-bound opportunity store, or `undefined` when unavailable (fails closed). */
  readonly getStore?: () => WakeDispositionStoreHandle | undefined;
  readonly now?: () => number;
}
