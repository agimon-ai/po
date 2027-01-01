export const COMMAND_NAME = 'tasks';

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

// ponytail: fixed thresholds, not person config. Move to po/config when someone asks to tune them.
/** A timebox window this close to its end counts as `soon` (capped at a quarter of the window). */
export const TIMEBOX_SOON_MS = 2 * HOUR_MS;
/** How far an ISO cutoff rolls once it passes, unless the timebox names a shift. */
export const TIMEBOX_ISO_SHIFT = '2h';
/** Shortest window or shift for one-off work. */
export const TIMEBOX_MIN_MS = 15 * MINUTE_MS;
/** Shortest window or shift for standing work, so it cannot wake an assistant every few minutes. */
export const TIMEBOX_STANDING_MIN_MS = HOUR_MS;
/** Longest window or shift: 12 weeks. */
export const TIMEBOX_MAX_MS = 12 * 7 * DAY_MS;
/** Most runs standing work may owe per window. */
export const TIMEBOX_TARGET_MAX = 24;
/** An undelegated `in_progress` task untouched this long is `stale`. */
export const STALE_TASK_MS = 2 * HOUR_MS;
/** A standing run in progress this long gets a wrap-up reminder. */
export const ROUTINE_RUN_LIMIT_MS = 30 * MINUTE_MS;
/** The same limit as a label for prompts and guidance. */
export const ROUTINE_RUN_LIMIT_LABEL = '30m';
/** At most one task reminder per this gap. */
export const REMINDER_MIN_GAP_MS = 15 * MINUTE_MS;
/** An untouched stale task repeats after 2h, then 4h, then 8h. */
export const REMINDER_REPEAT_BASE_MS = 2 * HOUR_MS;
/** Repeats per task since its last touch (stale backoff steps, or overrun notes one per shift). */
export const REMINDER_MAX_REPEATS = 3;
/** Lines in one reminder before the rest fold into `(+N more)`. */
export const REMINDER_MAX_LINES = 10;

/** How long a cockpit edit, removal or retry waits for the agent to apply it before offering Resend. */
export const TASK_ACK_TIMEOUT_MS = 2 * MINUTE_MS;

export const DEFAULT_RUN_TIMEOUT_MS = 20 * 60 * 1000;
