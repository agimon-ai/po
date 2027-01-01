import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

import type { FeedbackBlocker, FeedbackEscalation, QuestionParams } from '../../schemas/questionnaire';
import type { QuestionAnswer } from '../../types/questionnaire';

export type BlockerState = 'open' | 'answered' | 'declined' | 'withdrawn' | 'closed' | 'expired';

/** A position together with who held it. Another tenure is another person asked. */
export interface BlockerPosition {
  readonly positionId: string;
  readonly tenure: number;
}

export interface BlockerObjectiveKey {
  readonly ownerType: 'organization' | 'workspace' | 'position';
  readonly ownerId: string;
  readonly objectiveId: string;
}

export interface BlockerObjective extends BlockerObjectiveKey {
  readonly revision: number;
}

export interface BlockerSend {
  readonly number: number;
  /** The blocker revision this reader was shown. */
  readonly revision: number;
  /** Absent when the owner was asked. */
  readonly asked?: BlockerPosition;
  readonly at: number;
  readonly movesUpAt?: number;
}

export interface BlockerRecord {
  readonly id: string;
  readonly revision: number;
  readonly sessionId: string;
  readonly requestId: string;
  readonly author?: BlockerPosition;
  readonly escalation?: FeedbackEscalation;
  readonly blocker: FeedbackBlocker;
  readonly questions: QuestionParams['questions'];
  readonly objective?: BlockerObjective;
  readonly state: BlockerState;
  /** `owner`, `author`, `objective` or `position:<id>`. */
  readonly outcomeBy?: string;
  readonly answers?: readonly QuestionAnswer[];
  readonly reason?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly finishedAt?: number;
  readonly deliveredAt?: number;
  readonly lastSend?: BlockerSend;
}

export interface BlockerInput {
  readonly sessionId: string;
  /** The same request always means the same blocker, across retries and restarts. */
  readonly requestId: string;
  readonly author?: BlockerPosition;
  readonly escalation?: FeedbackEscalation;
  readonly blocker: FeedbackBlocker;
  readonly questions: QuestionParams['questions'];
  readonly objective?: BlockerObjective;
}

/** An assistant's right to answer, checked again inside the transaction that records the answer. */
export interface BlockerPositionAnswerer extends BlockerPosition {
  readonly stillHolds: () => boolean;
}

export type BlockerDecision =
  | { readonly state: 'answered'; readonly answers: unknown }
  | { readonly state: 'declined'; readonly reason?: string };

export type BlockerResult =
  | { readonly ok: true; readonly record: BlockerRecord }
  | { readonly ok: false; readonly reason: 'not-found' | 'finished' | 'changed' | 'not-asked' };

export interface BlockerStoreOptions {
  readonly database: ScopedPoDbNamespace;
  readonly now?: () => number;
  readonly id?: () => string;
}

/** Blockers that stay open until someone decides. No outcome here authorizes the blocked action. */
export interface BlockerStore {
  /** Saves a blocker once. Changed content makes a new revision that nobody has been asked about yet. */
  raise(input: BlockerInput): Promise<BlockerRecord>;
  /** Records who is asked now. Asking the same tenure about the same revision again changes nothing. */
  send(id: string, revision: number, to: (BlockerPosition & { movesUpAt?: number }) | 'owner'): Promise<BlockerResult>;
  decide(
    id: string,
    revision: number,
    by: BlockerPositionAnswerer | 'owner',
    decision: BlockerDecision,
  ): Promise<BlockerResult>;
  /** Only the assistant that raised it, or the current holder of the position it was raised for. */
  withdraw(id: string, by: { sessionId: string; positionId?: string }, reason: string): Promise<BlockerResult>;
  /** Ends every open blocker of an objective that finished. */
  closeObjective(objective: BlockerObjectiveKey): Promise<number>;
  get(id: string): Promise<BlockerRecord | undefined>;
  open(): Promise<BlockerRecord[]>;
  /** Every position asked about this revision so far, oldest first. */
  asked(id: string, revision: number): Promise<string[]>;
  /** Outcomes the author has not received. A position's current holder receives those of earlier holders. */
  owed(author: { sessionId: string; positionId?: string }): Promise<BlockerRecord[]>;
  /** Every outcome no author has received yet, oldest first. */
  undelivered(): Promise<BlockerRecord[]>;
  delivered(id: string): Promise<void>;
  /** Removes delivered outcomes finished before the given time. Open blockers are never removed. */
  cleanup(before: number): Promise<void>;
}
