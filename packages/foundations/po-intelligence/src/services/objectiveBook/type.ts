import type { PoMeasurementSource, PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { PoEvidenceCheckRequest, PoEvidenceCheckResult } from '@agimon-ai/po-core/review';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

import type { ObjectiveRules } from '../../schemas/objectiveRules';
import type { ObjectivePeriod, ObjectiveTiming } from '../objectivePeriod/type';
import type { ObjectiveReceipt, ProfileObjective } from '../objectives/type';
import type { ViewCorrections } from './corrections';
import type { ObjectiveMeasurements } from './measurements';
import type { ObjectiveReports } from './reports';
import type { ObjectiveReviews } from './reviews';
import type { EffectiveRules, RuleScope, SavedRules } from './rules';
import type { ObjectiveViews } from './views';

export type ObjectiveOwnerType = 'organization' | 'workspace' | 'position';

/** The full key. Two owners may use the same objective ID without ever meeting. */
export interface ObjectiveKey {
  readonly ownerType: ObjectiveOwnerType;
  readonly ownerId: string;
  readonly objectiveId: string;
}

export type ObjectiveDraft = ObjectiveTiming & {
  readonly measure: string;
  readonly unit: string;
  /** A count adds unique results. A level uses its latest reading and never adds up. */
  readonly kind: 'count' | 'level';
  readonly startValue: number;
  readonly target: number;
  readonly doneCondition: string;
  readonly requiredEvidence: string;
  /** Its own results or its children's, never both. */
  readonly numberSource: 'own' | 'children';
  readonly parent?: ObjectiveKey;
};

export type BookObjective = ObjectiveDraft & {
  readonly key: ObjectiveKey;
  readonly revision: number;
  readonly reason: string;
  readonly approvedBy: string;
  readonly decisionId?: string;
  readonly createdAt: number;
  readonly retired: boolean;
};

export type ObjectiveChange =
  | { readonly kind: 'create'; readonly key: ObjectiveKey; readonly draft: ObjectiveDraft }
  | {
      readonly kind: 'change';
      readonly key: ObjectiveKey;
      readonly expectedRevision: number;
      readonly draft: ObjectiveDraft;
    }
  | { readonly kind: 'retire'; readonly key: ObjectiveKey; readonly expectedRevision: number };

export interface ObjectiveApproval {
  readonly reason: string;
  readonly approvedBy: string;
  readonly decisionId?: string;
}

/** Only measured, checked and confirmed results move a number. */
export type ObjectiveProof = 'claimed' | 'entered' | 'measured' | 'checked' | 'confirmed';

export interface ObjectiveReading {
  readonly readingId: string;
  readonly key: ObjectiveKey;
  readonly revision: number;
  readonly period: ObjectivePeriod;
  readonly amount: number;
  readonly proof: ObjectiveProof;
  readonly evidenceKey: string;
  readonly sourceId: string;
  readonly positionId?: string;
  readonly tenure?: number;
  readonly recordedAt: number;
  /** Recorded after its period closed. A late claim is kept but never counts. */
  readonly late: boolean;
}

/** A result with what its number means, as the objective was when it was recorded. */
export interface UnconfirmedResult {
  readonly reading: ObjectiveReading;
  readonly measure: string;
  readonly unit: string;
  readonly timeZone: string;
}

export interface ObjectiveReadingInput {
  readonly readingId: string;
  readonly key: ObjectiveKey;
  readonly expectedRevision: number;
  readonly amount: number;
  readonly evidenceKey: string;
  /** Replaces an earlier reading of the same objective and period. */
  readonly corrects?: string;
}

/** A result backed by one tool call of the claiming session. The host works out its evidence. */
export type ObjectiveClaimInput = Omit<ObjectiveReadingInput, 'evidenceKey'> & { readonly toolCallId: string };

export interface BookCaller {
  readonly sessionId: string;
  readonly main: boolean;
}

export type ObjectiveMovement = 'rising' | 'flat' | 'falling' | 'unknown';

export interface ObjectiveBookStatus {
  readonly objective: BookObjective;
  readonly period: ObjectivePeriod;
  /** Absent while nothing proven is recorded. Missing is unknown, never zero. */
  readonly value?: number;
  /** Unavailable when the owner does not share its number now, or its source cannot be read. */
  readonly state: 'known' | 'unknown' | 'unavailable';
  readonly met: boolean;
  /** When this period's newest proven result was recorded. */
  readonly lastProvenAt?: number;
  readonly movement: ObjectiveMovement;
  /** Results waiting for proof. They do not move the number. */
  readonly unproven: number;
  /** For a number built from children: how many of them reported anything proven this period. */
  readonly children?: { readonly reporting: number; readonly total: number; readonly notAdded: number };
  /** The last eight periods, oldest first, ending with the current one. */
  readonly history: readonly { readonly period: ObjectivePeriod; readonly value?: number }[];
}

export interface ObjectiveImportResult {
  readonly imported: number;
  readonly alreadyImported: number;
  /** Old objective names with no matching definition. Reported, never guessed. */
  readonly unmatched: readonly string[];
}

export interface ObjectiveBookOptions {
  readonly connection: ScopedPoDbNamespace;
  readonly positions: () => PoPositionsService | undefined;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly sources?: () => Iterable<PoMeasurementSource>;
}

/** A fixed copy of what the author may share. Opening the source needs its own access check. */
export type DecisionEvidence = {
  readonly ref: string;
  /** A result in the book. If its proof or amount changes, the decision is void. */
  readonly readingId?: string;
} & (
  | { readonly copy: string; readonly withheld?: never }
  /** Why the author may not share it. Only the owner may then decide. */
  | { readonly withheld: string; readonly copy?: never }
);

/** Why the owner has to decide. Percentages are shares of the distance from the starting value to the target. */
export type OwnerReason =
  | { readonly kind: 'withheld' | 'organization' | 'rules' | 'nobody' }
  /** The last position that was asked and did not answer in time. */
  | { readonly kind: 'unanswered'; readonly positionId: string }
  | {
      readonly kind: 'limit';
      readonly positionId: string;
      readonly direction: 'raise' | 'lower';
      readonly allowed: number;
      readonly asked: number;
    };

export interface ObjectiveDecision {
  readonly decisionId: string;
  readonly itemRevision: number;
  readonly change: ObjectiveChange;
  /** The objective as it was when this was asked. */
  readonly before?: BookObjective;
  readonly digest: string;
  readonly reason: string;
  readonly evidence: readonly DecisionEvidence[];
  readonly author: { readonly positionId: string; readonly tenure: number };
  /** Absent when it waits for the owner, or when its author's own rules already allowed it. */
  readonly asked?: { readonly positionId: string; readonly tenure: number };
  /** Present while it waits for the owner. */
  readonly ownerReason?: OwnerReason;
  readonly askedAt: number;
  /** Absent for the owner. Silence never approves. */
  readonly movesUpAt?: number;
  readonly state: 'waiting' | 'applied' | 'declined' | 'cancelled';
  readonly decidedBy?: string;
  readonly outcomeReason?: string;
  readonly replacedBy?: string;
}

export type DecisionOutcome =
  | { readonly state: 'applied' | 'declined'; readonly decision: ObjectiveDecision }
  /** Someone already answered. Nothing was applied again. */
  | { readonly state: 'closed'; readonly decision: ObjectiveDecision }
  /** Something it rested on changed, so this answer was not used. */
  | { readonly state: 'replaced'; readonly reason: string; readonly next?: ObjectiveDecision };

export interface DecisionAnswer {
  readonly decisionId: string;
  readonly itemRevision: number;
  readonly digest: string;
  readonly answer: 'approve' | 'decline';
  readonly reason?: string;
}

export interface ObjectiveDecisions {
  propose(
    caller: BookCaller,
    change: ObjectiveChange,
    reason: string,
    evidence?: readonly DecisionEvidence[],
  ): Promise<ObjectiveDecision>;
  /** 'owner' only after the host proved it is the owner. */
  decide(caller: BookCaller | 'owner', input: DecisionAnswer): Promise<DecisionOutcome>;
  withdraw(caller: BookCaller, decisionId: string, reason: string): Promise<void>;
  /** Items for one position, or for the owner. */
  waitingFor(positionId?: string): Promise<readonly ObjectiveDecision[]>;
  read(decisionId: string): Promise<ObjectiveDecision | undefined>;
  /** Cancels items whose basis changed and moves unanswered ones up. Returns how many it replaced. */
  refresh(): Promise<number>;
  /** When the next unanswered item moves up, or undefined when none will. */
  nextMoveUp(): Promise<number | undefined>;
}

export type ObjectiveBookReader = Pick<ObjectiveBook, 'read' | 'list' | 'status' | 'onChanged'>;

export interface BookSetup {
  readonly rules: readonly {
    readonly scope: RuleScope;
    readonly expectedRevision: number;
    readonly rules: ObjectiveRules;
  }[];
  readonly objectives: readonly ObjectiveChange[];
}

export interface ObjectiveBook {
  /** Rules and objectives together, all or nothing. The caller must already have proved the owner approved them. */
  setup(setup: BookSetup, approval: ObjectiveApproval): Promise<void>;
  /** Fails exactly as setup would, and saves nothing. */
  checkSetup(setup: BookSetup): Promise<void>;
  /** The caller must already have proved who approved this. Applies every change or none. */
  apply(changes: readonly ObjectiveChange[], approval: ObjectiveApproval): Promise<readonly BookObjective[]>;
  read(key: ObjectiveKey): Promise<BookObjective | undefined>;
  list(owner?: Pick<ObjectiveKey, 'ownerType' | 'ownerId'>): Promise<readonly BookObjective[]>;
  /** An assistant's own claim. Its position, trust and tenure are checked in the same transaction. */
  claim(caller: BookCaller, input: ObjectiveReadingInput): Promise<ObjectiveReading>;
  /** A typed reading from a host-registered source. Never reachable from an assistant. */
  recordFromSource(
    input: ObjectiveReadingInput & { readonly sourceId: string; readonly proof: 'measured' | 'checked' | 'entered' },
  ): Promise<ObjectiveReading>;
  /** Counts at once when the check proves the exact amount. Without a reviewer it stays a claim. */
  claimChecked(
    caller: BookCaller,
    input: ObjectiveClaimInput,
    check: (request: PoEvidenceCheckRequest) => Promise<PoEvidenceCheckResult>,
  ): Promise<ObjectiveReading>;
  /** A supervisor, or the owner, vouches for a result. Never its author. */
  confirm(caller: BookCaller | 'owner', readingId: string): Promise<ObjectiveReading>;
  /** Results that count only after the owner confirms them, because no supervisor can. Newest first. */
  unconfirmed(): Promise<readonly UnconfirmedResult[]>;
  /** Pass a past instant to see the period it fell in, with every later proof and correction applied. */
  status(key: ObjectiveKey, at?: number): Promise<ObjectiveBookStatus>;
  /** Copies old journal receipts once each, as claims. The journal is never changed. */
  importReceipts(
    positionId: string,
    sessionId: string,
    objectives: readonly ProfileObjective[],
    receipts: readonly ObjectiveReceipt[],
  ): Promise<ObjectiveImportResult>;
  readonly decisions: ObjectiveDecisions;
  readonly measurements: ObjectiveMeasurements;
  readonly reports: ObjectiveReports;
  readonly reviews: ObjectiveReviews;
  readonly views: ObjectiveViews;
  readonly corrections: ViewCorrections;
  rules(scope: RuleScope): Promise<SavedRules>;
  rulesFor(position: Pick<PoPosition, 'id' | 'workspaceId'>): Promise<EffectiveRules>;
  /** The caller must already have proved that the host owner made this change. */
  setRules(scope: RuleScope, expectedRevision: number, rules: ObjectiveRules): Promise<SavedRules>;
  /** Every row, for a move to an older version that cannot read the book. */
  exportAll(): Promise<{ readonly version: 1; readonly tables: Readonly<Record<string, readonly object[]>> }>;
  onChanged(listener: () => void): () => void;
}
