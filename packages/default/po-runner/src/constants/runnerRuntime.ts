export const LEADER_SOURCE = '@agimon-ai/po-runner';
export const LEADER_GROUP_ORDER = 67;
export const ERR_REQUIRES_INTERACTIVE = '/runners requires interactive mode';
export const ERR_STOP_USAGE = 'Usage: /runners stop <runner-id> [reason]';
export const ERR_START_USAGE = 'Usage: /runners start [name=x] [cwd=y] [interactive=true] -- <command>';
export const SESSION_START_EVENT = 'session_start';
export const RUNNER_FINISHED_MESSAGE = 'po-runner-finished';
export const COMPLETED_STATE = 'completed';
export const RMUX_BACKEND = 'rmux';
export const STOPPED_REASON = 'stopped';
export const RUNNER_STATUS_KEY = 'po-runner-runners';
export const BACKGROUND_WORK_PROVIDER = 'po-runner';
export const RUNNER_FOOTER_ORDER = 10;
/** Fallback pass for what no notification reports; registrations and observed completions notify at once. */
export const RUNNER_STATUS_POLL_MS = 2000;
export const HISTORY_SWEEP_INTERVAL_MS = 600_000;
