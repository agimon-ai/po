/**
 * Shared timeout defaults for browse-tool execution paths.
 */

export const DEFAULT_TOOL_TIMEOUT_MS = 180_000;

/** Playwright action budget (click, fill, type, hover). A blocked action fails fast instead of hanging for minutes. */
export const DEFAULT_ACTION_TIMEOUT_MS = 15_000;

/** How long a locator waits for its element to attach before reporting `Element not found`. */
export const DEFAULT_LOCATE_TIMEOUT_MS = 5_000;

/** browser_run_code budget. Stays under the CLI client's 60s abort so the daemon stops waiting first. */
export const DEFAULT_RUN_CODE_TIMEOUT_MS = 45_000;

/** Largest text a tool returns inline; longer output is cut with a hint. */
export const MAX_TOOL_OUTPUT_CHARS = 10_000;

/** How long a parent waits for a spawned daemon to answer /health and confirm its claim. */
export const DEFAULT_STARTUP_WAIT_MS = 15_000;

/** Lifetime of a bootstrap claim. Must outlast startup so a slow boot is not reaped. */
export const DEFAULT_CLAIM_TTL_MS = 45_000;

/** How long `stop` waits for a daemon to exit after an accepted /shutdown request. */
export const DEFAULT_SHUTDOWN_GRACE_MS = 15_000;

/**
 * How long a terminating daemon has between SIGTERM and SIGKILL.
 * Closing several Chrome instances routinely takes seconds; a short grace here
 * kills the daemon mid-cleanup and orphans its browsers.
 */
export const DEFAULT_KILL_GRACE_MS = 10_000;

/** Upper bound on a daemon's own graceful shutdown before it forces exit. */
export const SHUTDOWN_HARD_TIMEOUT_MS = 30_000;

/** Interval between /health polls while waiting for a daemon to come up or go down. */
export const HEALTH_POLL_INTERVAL_MS = 250;

const readPositiveIntEnv = (
  name: string,
  fallback: number,
  env?: Readonly<Record<string, string | undefined>>,
): number => {
  const parsed = Number(env?.[name]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

export const getStartupWaitMs = (env?: Readonly<Record<string, string | undefined>>): number =>
  readPositiveIntEnv('BROWSE_TOOL_STARTUP_WAIT_MS', DEFAULT_STARTUP_WAIT_MS, env);

export const getShutdownGraceMs = (env?: Readonly<Record<string, string | undefined>>): number =>
  readPositiveIntEnv('BROWSE_TOOL_SHUTDOWN_GRACE_MS', DEFAULT_SHUTDOWN_GRACE_MS, env);

export const getKillGraceMs = (env?: Readonly<Record<string, string | undefined>>): number =>
  readPositiveIntEnv('BROWSE_TOOL_KILL_GRACE_MS', DEFAULT_KILL_GRACE_MS, env);

/**
 * A claim must outlive the startup wait, otherwise it can be reaped out from
 * under a daemon that is still booting.
 */
export const getClaimTtlMs = (env?: Readonly<Record<string, string | undefined>>): number =>
  Math.max(readPositiveIntEnv('BROWSE_TOOL_CLAIM_TTL_MS', DEFAULT_CLAIM_TTL_MS, env), getStartupWaitMs(env) + 5_000);
