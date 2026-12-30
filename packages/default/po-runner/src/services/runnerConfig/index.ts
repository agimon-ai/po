import {
  BG_THRESHOLD_MS_ENV,
  DEFAULT_BG_THRESHOLD_MS,
  DEFAULT_ERROR_BUDGET_RATIO,
  DEFAULT_ERROR_MAX_ENTRIES,
  DEFAULT_ERROR_MAX_VARIANTS_JOINED,
  DEFAULT_HEAD_RATIO,
  DEFAULT_LOG_MAX_BYTES,
  DEFAULT_LOG_TTL_MS,
  DEFAULT_MAX_COMPLETED_RUNNERS,
  DEFAULT_RESULT_MAX_BYTES,
  DEFAULT_RESULT_MAX_LINES,
  DEFAULT_RESULT_MAX_TOKENS,
  DEFAULT_SUCCESS_RESULT_MAX_BYTES,
  DEFAULT_SUCCESS_RESULT_MAX_TOKENS,
  LOG_MAX_BYTES_ENV,
  LOG_TTL_MS_ENV,
  MAX_COMPLETED_RUNNERS_ENV,
  RESULT_MAX_BYTES_ENV,
  RESULT_MAX_TOKENS_ENV,
  SUCCESS_RESULT_MAX_BYTES_ENV,
  SUCCESS_RESULT_MAX_TOKENS_ENV,
} from '../../constants/runnerConfig';
/**
 * Extension configuration, read from the environment.
 *
 * Env rather than a config file, matching po-task: po already carries
 * per-launch state to Pi through env vars.
 */
/** Unscoped override for the runner log directory. */
import type { RunnerSettings } from '../../types/runnerSettings';

/** A bash call still running at this point is promoted to a named runner. */
/** Tool results past this size are excerpted and spilled to the log file. */
/** Line ceiling for a single tool result, applied alongside the byte ceiling. */
/**
 * A successful command gets a much smaller budget than a failing one. Exiting 0
 * has already reported the outcome, so its output buys far less than a failure's.
 */
/**
 * Token ceilings sit alongside the byte ones because bytes do not track context
 * cost: 8 KiB of prose is roughly 2k tokens, while 8 KiB of base64 or CJK is
 * several times that. Whichever ceiling binds first wins.
 */
/** Share of the budget spent on the leading excerpt; the remainder goes to the tail. */
/** Share reserved for errors rescued from the elided middle, when any exist. */
/** Distinct failures rescued from the elided middle. */
/** Variants joined inside one bracket before the rest become a count. */
/** Legacy rotation value retained so existing configuration imports remain compatible. */
/** Retention window for logs with no live registry record. */
/**
 * Completed runners a single session keeps on disk.
 *
 * A count bound, not just an age one, because a session that stays open for a
 * working day never ages its own records past the TTL: they would accumulate
 * for as long as the session lives.
 */

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Age at which a bash call becomes a background runner. */
export function getBackgroundThresholdMs(env: Record<string, string | undefined> = {}): number {
  return positiveNumber(env[BG_THRESHOLD_MS_ENV], DEFAULT_BG_THRESHOLD_MS);
}

/** Byte ceiling for a single tool result before tail truncation kicks in. */
export function getResultMaxBytes(
  env: Record<string, string | undefined> = {},
  settings: RunnerSettings = runnerSettingsState.value,
): number {
  return positiveNumber(env[RESULT_MAX_BYTES_ENV], settings.maxResultBytes ?? DEFAULT_RESULT_MAX_BYTES);
}

/** Legacy rotation setting retained for public API compatibility. */
export function getLogMaxBytes(env: Record<string, string | undefined> = {}): number {
  return positiveNumber(env[LOG_MAX_BYTES_ENV], DEFAULT_LOG_MAX_BYTES);
}

/** Retention window for orphaned runner logs. */
export function getLogTtlMs(env: Record<string, string | undefined> = {}): number {
  return positiveNumber(env[LOG_TTL_MS_ENV], DEFAULT_LOG_TTL_MS);
}

/** Completed runners one session retains before the oldest are swept. */
export function getMaxCompletedRunners(env: Record<string, string | undefined> = {}): number {
  return positiveNumber(env[MAX_COMPLETED_RUNNERS_ENV], DEFAULT_MAX_COMPLETED_RUNNERS);
}

/**
 * Project settings sit below the environment on purpose: a checked-in file is
 * the project's baseline, while an environment variable is set for one run.
 */
import { runnerSettingsState } from '../../models/runnerSettings';

export function setRunnerSettings(settings: RunnerSettings): void {
  runnerSettingsState.value = settings;
}

export function getRunnerSettings(): RunnerSettings {
  return runnerSettingsState.value;
}

/** Byte ceiling for the result of a command that succeeded. */
export function getSuccessResultMaxBytes(
  env: Record<string, string | undefined> = {},
  settings: RunnerSettings = runnerSettingsState.value,
): number {
  return positiveNumber(
    env[SUCCESS_RESULT_MAX_BYTES_ENV],
    settings.successMaxResultBytes ?? DEFAULT_SUCCESS_RESULT_MAX_BYTES,
  );
}

/** Token ceiling for a single tool result. */
export function getResultMaxTokens(
  env: Record<string, string | undefined> = {},
  settings: RunnerSettings = runnerSettingsState.value,
): number {
  return positiveNumber(env[RESULT_MAX_TOKENS_ENV], settings.maxResultTokens ?? DEFAULT_RESULT_MAX_TOKENS);
}

/** Token ceiling for the result of a command that succeeded. */
export function getSuccessResultMaxTokens(
  env: Record<string, string | undefined> = {},
  settings: RunnerSettings = runnerSettingsState.value,
): number {
  return positiveNumber(
    env[SUCCESS_RESULT_MAX_TOKENS_ENV],
    settings.successMaxResultTokens ?? DEFAULT_SUCCESS_RESULT_MAX_TOKENS,
  );
}

/** Line ceiling for a single tool result. */
export function getResultMaxLines(settings: RunnerSettings = runnerSettingsState.value): number {
  return settings.maxResultLines ?? DEFAULT_RESULT_MAX_LINES;
}

export function getHeadRatio(settings: RunnerSettings = runnerSettingsState.value): number {
  return settings.headRatio ?? DEFAULT_HEAD_RATIO;
}

export function getErrorBudgetRatio(settings: RunnerSettings = runnerSettingsState.value): number {
  return settings.errorBudgetRatio ?? DEFAULT_ERROR_BUDGET_RATIO;
}

export function getErrorMaxEntries(settings: RunnerSettings = runnerSettingsState.value): number {
  return settings.errorMaxEntries ?? DEFAULT_ERROR_MAX_ENTRIES;
}

export function getErrorMaxVariantsJoined(settings: RunnerSettings = runnerSettingsState.value): number {
  return settings.errorMaxVariantsJoined ?? DEFAULT_ERROR_MAX_VARIANTS_JOINED;
}

/** Extra severity patterns appended to the built-in matcher. */
export function getErrorPatterns(settings: RunnerSettings = runnerSettingsState.value): readonly string[] {
  return settings.errorPatterns ?? [];
}

/** Defaults for agent-owned, noninteractive child processes only. Explicit settings still win. */
export function noninteractiveEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  workers = 2,
): Record<string, string> {
  return {
    NX_NATIVE_COMMAND_RUNNER: environment.NX_NATIVE_COMMAND_RUNNER ?? 'false',
    NX_TUI: environment.NX_TUI ?? 'false',
    NX_PARALLEL: environment.NX_PARALLEL ?? String(Math.max(1, Math.floor(workers / 2))),
    PO_RUNNER_MAX_WORKERS: environment.PO_RUNNER_MAX_WORKERS ?? String(workers),
    PLAYWRIGHT_WORKERS: environment.PLAYWRIGHT_WORKERS ?? String(Math.max(1, Math.floor(workers / 2))),
    VITEST_MAX_WORKERS: environment.VITEST_MAX_WORKERS ?? String(workers),
  };
}
