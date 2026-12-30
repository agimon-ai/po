/**
 * Why a task is in the reminder. `stale` is an in_progress task nobody has touched for hours; `wrapup` is a
 * standing run in progress past its run limit.
 */
export type ReminderKind = 'wrapup' | 'overrun' | 'soon' | 'stale' | 'today' | 'later';

/** One task as the reminder sees it now. Rank: later 0, today 1, soon or stale 2, overrun 3, wrapup 4. */
export interface ReminderItem {
  id: number;
  rank: number;
  kind: ReminderKind;
  /** The task's `updatedAt`: when it advances the task was touched, and its repeat count starts over. */
  updatedAt?: string;
  /** The timebox counter now, so a rolled window is seen without a clock tick writing anything. */
  window?: number;
  /** Standing work: a new window starts over silently instead of counting as a repeat. */
  standing?: boolean;
  line: string;
}

export interface ReminderMemory {
  rank: number;
  updatedAt?: string;
  window?: number;
  /** When this item was last shown or touched, in epoch ms. */
  remindedAt: number;
  repeats: number;
}

export interface ReminderState {
  /** False after start, compaction or tree navigation: the next note goes out once if anything is urgent. */
  primed: boolean;
  lastSentAt?: number;
  items: Record<number, ReminderMemory>;
}

export interface ReminderPlan {
  /** The note text to append, or undefined when nothing should be sent. */
  send?: string;
  /** Commit only once `send` landed (or right away when there is nothing to send). */
  next: ReminderState;
}
