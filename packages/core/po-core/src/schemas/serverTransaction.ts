import type { DiCellFactory } from '@agimon-ai/po-di/transaction';

import { defineServiceContract } from './serverScope';

export {
  DI_RUNTIME_INSTANCE_ID,
  DI_TX_PARTICIPANT_SYMBOL,
  DiRealmMismatchError,
  diRuntimeInstanceId,
} from '@agimon-ai/po-di/transaction';
export type {
  AtomicSnapshotCell,
  CellSwapDescriptor,
  DiCellFactory,
  DiTransactionParticipant,
  DiTransactionStage,
  PreparedCellSwap,
} from '@agimon-ai/po-di/transaction';

export type {
  PendingPackageDesired,
  PreparedReconcileHandle,
  ReconcilePackageOutcome,
  ScopeMutationOrigin,
  ScopePublicationCoordinator,
  ServerAppliedGenerationMap,
} from './serverPublication';

export interface BoundaryLease {
  readonly sessionId: string;
  readonly publicationChain: Promise<void>;
  publish<T>(work: () => Promise<T>): Promise<T>;
}

export interface BoundaryOwnershipRegistry {
  active(sessionId: string): BoundaryLease | undefined;
  /** Drain nested publications before releasing the session's boundary. */
  runWithToolBoundaryOwnership<T>(sessionId: string, work: (lease: BoundaryLease) => Promise<T>): Promise<T>;
}

export interface ToolBoundaryExecutionScope {
  readonly sessionId: string;
  readonly ownership: BoundaryOwnershipRegistry;
  runAtToolBoundary<T>(work: () => Promise<T>): Promise<T>;
}

export interface ToolBoundaryHoldWave {
  readonly sessions: readonly ToolBoundaryExecutionScope[];
  readonly timeoutMs: number;
  readonly onTimeout?: (waiting: number) => void;
  readonly onReadyAfterTimeout?: () => void;
}

/** Session-owned state survives catalog replacement without replaying session_start. */
export interface ModeSessionLifecycleCoordinator {
  readonly started: boolean;
  readonly stopped: boolean;
  readonly lastPublishedKey: string | null;
  readonly activeOwnerToken: object | null;
  readonly suppressProjectionWrites: boolean;
}

export const PO_TRANSACTION_FACTORY_CONTRACT = defineServiceContract<DiCellFactory>()('po/transaction-factory', {
  scope: 'host',
  description: 'Create transaction cells for atomic service publication and retirement.',
});
