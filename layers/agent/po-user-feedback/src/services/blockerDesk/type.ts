import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';

import type { BlockerChart } from '../blockerDuty/type';
import type {
  BlockerDecision,
  BlockerInput,
  BlockerObjectiveKey,
  BlockerRecord,
  BlockerStore,
} from '../blockerStore/type';

export type BlockerDeskChart = BlockerChart & Pick<PoPositionsService, 'positionOf' | 'verifyCaller'>;

export interface BlockerDeskOptions {
  readonly store: BlockerStore;
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
  /** Refuse creating new blockers while keeping reads, updates and resolution of existing ones open. */
  readonly newBlockersDisabled?: boolean;
}

export interface BlockerRequest extends Pick<BlockerInput, 'blocker' | 'questions' | 'objective' | 'escalation'> {
  /** An open blocker of the same author to change. Everyone asked before must be asked again. */
  readonly updates?: string;
}

/** Joins stored blockers with the current chart: who raised one, who may answer it, and who hears the outcome. */
export interface BlockerDesk {
  /** Change sequence for this mounted projection, including routing changes. */
  readonly revision: number;
  readonly writing?: boolean;
  raise(sessionId: string, requestId: string, request: BlockerRequest): Promise<BlockerRecord>;
  /** Every open blocker on this host. */
  open(): Promise<BlockerRecord[]>;
  /** Ends every open blocker of an objective that finished. */
  closeObjective(objective: BlockerObjectiveKey): Promise<number>;
  /** Blockers that wait for the owner now. */
  forOwner(): Promise<BlockerRecord[]>;
  /** Open blockers this session, or the position it holds, raised. */
  raisedBy(sessionId: string): Promise<BlockerRecord[]>;
  /** Blockers this session's position is asked about now. */
  waitingFor(sessionId: string): Promise<BlockerRecord[]>;
  get(id: string): Promise<BlockerRecord | undefined>;
  decide(by: { sessionId: string } | 'owner', id: string, revision: number, decision: BlockerDecision): Promise<void>;
  withdraw(sessionId: string, id: string, reason: string): Promise<void>;
  /** The session that speaks for the author now, or undefined while its position is vacant or the chart is away. */
  receiver(record: BlockerRecord): string | undefined;
  undelivered(): Promise<BlockerRecord[]>;
  delivered(id: string): Promise<void>;
  titleOf(positionId: string): string | undefined;
  /** Called after a blocker or the chart changed. */
  onChanged(listener: () => void): () => void;
  follow(chart: BlockerDeskChart): () => void;
  dispose(): Promise<void>;
}
