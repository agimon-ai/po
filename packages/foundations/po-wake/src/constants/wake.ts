export const COMMAND_NAME = 'wake';
export const COMMAND_DESCRIPTION =
  'List the standing work that decides whether this assistant is woken; `describe` shows its next wake and why';

export const WAKE_CHECKPOINT_TYPE = 'po.wake-checkpoint';
export const WAKE_NUDGE_TYPE = 'wake-nudge';
/** Diagnostics only: one entry per delivery or planner result, never the nudge text. */
export const WAKE_OUTCOME_TYPE = 'po.wake-outcome';
/** Delivered one-shot setup keys per provider source, separate from routine deduplication. */
export const WAKE_SETUP_TYPE = 'po.wake-setup';
/**
 * The host's own records of a session: its settings, modes, identity and turn ends. It writes them again whenever it opens
 * the session, also for a wake check, so they never mean that the conversation changed. Stored names, so they stay.
 */
export const SESSION_STATE_TYPES: readonly string[] = [
  'po-context',
  'po-modes',
  'po-profile-identity',
  'po-agent-model',
  'po-autocompact-state',
  'po.settings-switch.v1',
  'po.agent-settled',
];
export const LEGACY_WAKE_NUDGE_TYPE = 'calendar-wake-nudge';
export const LEGACY_PASSIVE_NOTICE_TYPE = 'calendar-outcome';

/** Bounds for a planned `self` wake, shared by the scheduler and delivery. */
export const SELF_WAKE_MIN_DELAY_MS = 5 * 60 * 1000;
export const SELF_WAKE_MAX_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
export const SELF_WAKE_MAX_PROMPT = 4000;

/** Default and bounding limits for the proactive wake evaluator fork. */
export const EVALUATOR_DEFAULT_MAX_TURNS = 12;
export const EVALUATOR_MIN_MAX_TURNS = 1;
export const EVALUATOR_MAX_MAX_TURNS = 32;
export const EVALUATOR_DEFAULT_TIMEOUT_MS = 120_000;
export const EVALUATOR_MIN_TIMEOUT_MS = 1_000;
export const EVALUATOR_MAX_TIMEOUT_MS = 10 * 60 * 1000;
export const EVALUATOR_MAX_IDLE_STEERS = 3;
export const EVALUATOR_MAX_REEVALUATIONS = 2;
