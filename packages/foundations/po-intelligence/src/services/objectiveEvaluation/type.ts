import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { OwnObjectives } from '../objectiveBook/session';
import type { ObjectiveStatus } from '../objectives/type';

export interface ObjectiveEvaluationGap {
  /** Stable hex SHA-256 key derived from (selectionKey when missing, definitionToken, id, actual, gap, start, end). */
  readonly key: string;
  /** Compact single-line summary for repeated or summary rendering. */
  readonly line: string;
  /** Full nudge text including key prefix and steering instruction. */
  readonly text: string;
  /** A bare ID is the assistant's own profile objective. One in the book is its full key as text. */
  readonly objectiveId: string;
  readonly definitionToken: string;
  readonly windowId?: string;
  /** Absent while nothing proven is recorded. Missing is unknown, never zero. */
  readonly actual?: number;
  readonly target: number;
  readonly gap: string;
  readonly start?: number;
  readonly end?: number;
  readonly missing?: 'profile' | 'objectives';
}

export type ObjectiveGaps =
  | { readonly state: 'known'; readonly gaps: readonly ObjectiveEvaluationGap[] }
  | { readonly state: 'unavailable'; readonly reason: 'inactive' | 'unreadable' };

/** The book as this session's position sees it now. */
export interface ObjectiveEvaluationBook {
  /** Undefined while the session holds no position. */
  own(): Promise<OwnObjectives | undefined>;
  onChanged(listener: () => void): () => void;
}

export interface PoObjectiveEvaluationService {
  /**
   * Returns the cached, deeply frozen ObjectiveStatus, or undefined when objectives are inactive or unavailable.
   */
  status(input?: { runId?: string }): Promise<ObjectiveStatus | undefined>;
  /**
   * Returns current unmet gaps of the profile and of the position's objectives in the book (or a single missing profile/objectives gap when applicable),
   * each with a stable key and ready-to-render display line/text. An empty list means every objective is met.
   * Reports unavailable when objectives are inactive or cannot be read, so nobody mistakes that for no gaps.
   */
  gaps(): Promise<ObjectiveGaps>;
  /**
   * Subscribes to objective evaluation invalidations (record commit, profile/selection change,
   * activation/deactivation). Returns an unsubscribe function.
   */
  subscribe(listener: () => void): () => void;
}

export const PO_OBJECTIVE_EVALUATION_CONTRACT = defineServiceContract<PoObjectiveEvaluationService>()(
  'po/objective-evaluation',
  {
    scope: 'session',
    description:
      'Read cached objective evaluation status, unmet gaps, and invalidation notifications for this session.',
  },
);
