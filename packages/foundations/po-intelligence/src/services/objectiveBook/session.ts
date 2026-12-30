import type { PoPositionBlockersService, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { PoEvidenceCheckService } from '@agimon-ai/po-core/review';

import { ObjectiveBookError } from '../../dataTypes/objectiveBookErrors';
import type { ImprovementRequestInput, ObjectiveReviewInput } from '../../schemas/objectiveReviews';
import type { ObjectiveViewInput, ViewCorrectionAnswerInput } from '../../schemas/objectiveViews';
import type { ObjectiveReceipt, ProfileObjective } from '../objectives/type';
import type { ChangeOutcome } from './comparison';
import type { ViewCorrection } from './corrections';
import type { ObjectiveReport } from './reports';
import {
  type DailyReview,
  type ImprovementRequest,
  type ObjectiveLesson,
  ownsObjective,
  type ReviewTask,
} from './reviews';
import { objectivesOf, readBlockers, teamBelow, type TeamRow, teamRows, visibleRows } from './team';
import type {
  DecisionAnswer,
  DecisionEvidence,
  DecisionOutcome,
  ObjectiveBook,
  ObjectiveBookStatus,
  ObjectiveChange,
  ObjectiveClaimInput,
  ObjectiveDecision,
  ObjectiveImportResult,
  ObjectiveKey,
  ObjectiveReading,
  ObjectiveReadingInput,
} from './type';
import type { ObjectiveView } from './views';

export type OwnObjectives =
  | { readonly available: false; readonly reason: 'storage' | 'positions' | 'no-position' }
  | {
      readonly available: true;
      readonly position: { readonly id: string; readonly title: string; readonly tenure: number };
      readonly objectives: readonly ObjectiveBookStatus[];
    };

/** One assistant's view of the book: its own position, and its workspace when it leads one. */
export interface SessionObjectiveBook {
  own(): Promise<OwnObjectives>;
  claim(input: ObjectiveReadingInput | ObjectiveClaimInput, signal: AbortSignal): Promise<ObjectiveReading>;
  confirm(readingId: string): Promise<ObjectiveReading>;
  /** Decisions that wait for this assistant's position now. */
  waiting(): Promise<readonly ObjectiveDecision[]>;
  /** Everyone below this position now. Blocker text comes from direct reports only. */
  team(): Promise<TeamView>;
  /** The newest report of this position or one below it, or that of one period. Rows it may no longer see are left out. */
  report(input?: { readonly positionId?: string; readonly periodStart?: number }): Promise<ObjectiveReport | undefined>;
  /** Today's review of this position, and its newest recorded days. */
  review(): Promise<{ readonly today?: ReviewTask; readonly days: readonly DailyReview[] }>;
  finishReview(input: ObjectiveReviewInput): Promise<DailyReview>;
  /** Lessons of this position and the ones below it, or of one of them. */
  lessons(positionId?: string): Promise<readonly ObjectiveLesson[]>;
  requestImprovement(input: ImprovementRequestInput): Promise<ImprovementRequest>;
  /** What one change of an objective it may see led to. */
  outcome(key: ObjectiveKey, revision?: number): Promise<ChangeOutcome>;
  /** Pages this position made for the owner. */
  views(): Promise<readonly ObjectiveView[]>;
  publishView(input: ObjectiveViewInput): Promise<ObjectiveView>;
  removeView(viewId: string): Promise<boolean>;
  /** What the owner said is wrong with this position's pages and nobody answered yet. */
  corrections(): Promise<readonly ViewCorrection[]>;
  answerCorrection(input: ViewCorrectionAnswerInput): Promise<ViewCorrection>;
  /** One decision this position proposed or was asked about. */
  decision(decisionId: string): Promise<ObjectiveDecision | undefined>;
  propose(change: ObjectiveChange, reason: string, evidence?: readonly DecisionEvidence[]): Promise<ObjectiveDecision>;
  decide(answer: DecisionAnswer): Promise<DecisionOutcome>;
  withdraw(decisionId: string, reason: string): Promise<void>;
  importReceipts(
    objectives: readonly ProfileObjective[],
    receipts: readonly ObjectiveReceipt[],
  ): Promise<ObjectiveImportResult | undefined>;
}

export interface TeamView {
  readonly positionId: string;
  readonly team: readonly TeamRow[];
  /** Services that are not running. What they would add is unknown, not empty. */
  readonly missing: readonly ('blockers' | 'reviewer')[];
}

export function createSessionObjectiveBook(options: {
  readonly sessionId: string;
  readonly book: () => ObjectiveBook | undefined;
  readonly positions: () => PoPositionsService | undefined;
  readonly evidence?: () => PoEvidenceCheckService | undefined;
  readonly blockers?: () => PoPositionBlockersService | undefined;
}): SessionObjectiveBook {
  const { sessionId } = options;
  const caller = { sessionId, main: true };
  const current = () => {
    const book = options.book();
    if (!book) throw new Error('The objective book is unavailable on this host. Nothing was saved.');
    return book;
  };
  const seat = () => {
    const check = options.positions()?.verifyCaller(caller);
    return check?.ok ? check.position : undefined;
  };
  const filled = () => {
    const position = seat();
    if (!position) throw new ObjectiveBookError({ fault: 'not-allowed' });
    return position;
  };
  const charted = () => {
    const chart = options.positions();
    if (!chart) throw new ObjectiveBookError({ fault: 'positions-unavailable' });
    return chart;
  };
  /** The seat may change while a read runs. A former holder gets nothing. */
  const unchanged = (position: { readonly id: string; readonly tenure: number }) => {
    const still = seat();
    if (still?.id !== position.id || still.tenure !== position.tenure)
      throw new ObjectiveBookError({ fault: 'not-allowed' });
  };
  return {
    async own() {
      const book = options.book();
      if (!book) return { available: false, reason: 'storage' };
      if (!options.positions()) return { available: false, reason: 'positions' };
      const position = seat();
      if (!position) return { available: false, reason: 'no-position' };
      const statuses: ObjectiveBookStatus[] = [];
      for (const { key } of await objectivesOf(book, position)) statuses.push(await book.status(key));
      // The seat may change while these reads run. A former holder gets nothing.
      const still = seat();
      if (still?.id !== position.id || still.tenure !== position.tenure)
        return { available: false, reason: 'no-position' };
      return {
        available: true,
        position: { id: position.id, title: position.title, tenure: position.tenure },
        objectives: statuses,
      };
    },
    claim: async (input, signal) =>
      'toolCallId' in input
        ? current().claimChecked(
            caller,
            input,
            async (request) => (await options.evidence?.()?.check(request, signal)) ?? { state: 'unavailable' },
          )
        : current().claim(caller, input),
    confirm: (readingId) => current().confirm(caller, readingId),
    async waiting() {
      const book = current();
      const position = filled();
      const items = await book.decisions.waitingFor(position.id);
      unchanged(position);
      return items.filter(({ asked }) => asked?.tenure === position.tenure);
    },
    async team() {
      const book = current();
      const position = filled();
      const chart = charted();
      const below = teamBelow(chart, position.id);
      const blockers = await readBlockers(options.blockers?.());
      const members = chart.list().filter(({ id }) => below.has(id));
      const rows = await teamRows(book, members, blockers);
      unchanged(position);
      return {
        positionId: position.id,
        team: visibleRows(charted(), position.id, rows),
        missing: [
          ...(blockers === undefined ? (['blockers'] as const) : []),
          ...(options.evidence?.()?.ready() ? [] : (['reviewer'] as const)),
        ],
      };
    },
    async report({ positionId, periodStart } = {}) {
      const book = current();
      const position = filled();
      const id = positionId ?? position.id;
      const found = await book.reports.read(id, periodStart);
      unchanged(position);
      const chart = charted();
      if (id !== position.id && !teamBelow(chart, position.id).has(id))
        throw new ObjectiveBookError({ fault: 'not-allowed' });
      return found && { ...found, rows: visibleRows(chart, position.id, found.rows) };
    },
    async review() {
      const book = current();
      const position = filled();
      const today = await book.reviews.today(position);
      const days = await book.reviews.days(position.id);
      unchanged(position);
      return { ...(today === undefined ? {} : { today }), days };
    },
    finishReview: async (input) => current().reviews.finish(caller, input, await readBlockers(options.blockers?.())),
    async lessons(positionId) {
      const book = current();
      const position = filled();
      const seen = [position.id, ...teamBelow(charted(), position.id).keys()];
      if (positionId !== undefined && !seen.includes(positionId))
        throw new ObjectiveBookError({ fault: 'not-allowed' });
      const found = await book.reviews.lessons(positionId === undefined ? seen : [positionId]);
      unchanged(position);
      const still = teamBelow(charted(), position.id);
      return found.filter((lesson) => lesson.positionId === position.id || still.has(lesson.positionId));
    },
    requestImprovement: async (input) => current().reviews.request(caller, input),
    async outcome(key, revision) {
      const book = current();
      const position = filled();
      const chart = charted();
      const team = key.ownerType === 'position' && teamBelow(chart, position.id).has(key.ownerId);
      if (!team && !ownsObjective(chart, position, key)) throw new ObjectiveBookError({ fault: 'not-allowed' });
      const found = await book.reviews.outcome(key, revision);
      unchanged(position);
      return found;
    },
    async views() {
      const book = current();
      const position = filled();
      const found = await book.views.list(position.id);
      unchanged(position);
      return found;
    },
    publishView: async (input) => current().views.publish(caller, input),
    removeView: async (viewId) => current().views.remove(caller, viewId),
    async corrections() {
      const book = current();
      const position = filled();
      const found = await book.corrections.open(position.id);
      unchanged(position);
      return found;
    },
    answerCorrection: async (input) => current().corrections.answer(caller, input),
    async decision(decisionId) {
      const book = current();
      const position = filled();
      const found = await book.decisions.read(decisionId);
      unchanged(position);
      const mine = found?.author.positionId === position.id || found?.asked?.positionId === position.id;
      return mine ? found : undefined;
    },
    propose: async (change, reason, evidence) => current().decisions.propose(caller, change, reason, evidence),
    decide: async (answer) => current().decisions.decide(caller, answer),
    withdraw: async (decisionId, reason) => current().decisions.withdraw(caller, decisionId, reason),
    async importReceipts(objectives, receipts) {
      const book = options.book();
      const position = seat();
      if (!book || !position || receipts.length === 0) return undefined;
      return book.importReceipts(position.id, sessionId, objectives, receipts);
    },
  };
}
