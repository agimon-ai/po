import { Effect } from 'effect';

import { poBoundaryFailure, runPoBoundaryPromise } from '../schemas/effectBoundary.ts';

/** Longest a live package `import()` may take before it is abandoned and poisoned. */
export const LIVE_IMPORT_TIMEOUT_MS = 15_000;
/** Longest a package factory (server plugin apply, MCP session, Pi factory) may take. */
export const LIVE_FACTORY_TIMEOUT_MS = 10_000;

/**
 * Bounds one host-awaited step of package code.
 *
 * The abandoned promise keeps running, because a module cannot be cancelled; its late
 * rejection is observed here so it never surfaces as an unhandled rejection.
 */
export function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  work.catch(() => undefined);
  return runPoBoundaryPromise(
    Effect.tryPromise({ try: () => work, catch: poBoundaryFailure }).pipe(
      Effect.raceFirst(
        Effect.callback<never, ReturnType<typeof poBoundaryFailure>>((resume) => {
          const timer = setTimeout(
            () => resume(Effect.fail(poBoundaryFailure(new Error(`${label} timed out after ${String(ms)} ms`)))),
            ms,
          );
          timer.unref?.();
          return Effect.sync(() => clearTimeout(timer));
        }),
      ),
    ),
  );
}

export interface LiveImportGuard {
  /** Defaults to `LIVE_IMPORT_TIMEOUT_MS`. */
  readonly importTimeoutMs?: number;
  /** Defaults to `LIVE_FACTORY_TIMEOUT_MS`. */
  readonly factoryTimeoutMs?: number;
  /**
   * URLs whose import timed out or threw in this process (excluding transient static-link
   * `ERR_MODULE_NOT_FOUND` failures). Shared across loaders so a bad package is skipped
   * everywhere until its content, and so its URL, changes.
   */
  readonly poisoned?: Set<string>;
}

/**
 * Detects a Node ESM `ERR_MODULE_NOT_FOUND` thrown during static graph linking
 * (`ModuleJob.syncLink` / `ModuleJob.link`), before any module in the linked graph evaluates.
 *
 * Dynamic `import()` failures during evaluation lack those link frames, so they still poison.
 * Retrying never cache-busts the URL: if a module already started evaluating and dynamically
 * imported a subgraph that failed to link, Node returns its cached rejection instead of replaying.
 */
function isTransientMissingDependencyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, stack } = error as { code?: unknown; stack?: unknown };
  if (code !== 'ERR_MODULE_NOT_FOUND') return false;
  return typeof stack === 'string' && /\bat ModuleJob\.(?:syncLink|link)\b/.test(stack);
}

/** Imports a live package URL under a timeout, skipping and recording poisoned URLs. */
export async function guardedImport(
  url: string,
  importer: (url: string) => Promise<unknown>,
  guard: LiveImportGuard,
  preflighted = false,
): Promise<unknown> {
  if (guard.poisoned?.has(url))
    throw new Error('skipped: this package content failed to load earlier and retries only after it changes');
  try {
    return await withTimeout(
      Promise.resolve().then(() => importer(url)),
      guard.importTimeoutMs ?? LIVE_IMPORT_TIMEOUT_MS,
      'import',
    );
  } catch (error) {
    // A graph-backed load has already passed the retryable preflight. Never infer safety
    // from stack frames after crossing that boundary. Only legacy entries lack preflight.
    if (preflighted || !isTransientMissingDependencyError(error)) guard.poisoned?.add(url);
    throw error;
  }
}
