import { BACKGROUND_CONTEXT, type FileSystem, readTextIfExists, withAbortSignal } from '@agimon-ai/po-core/platform';
import { Cache, Effect } from 'effect';

import { ReviewsConfigLoadError } from '../../dataTypes/ReviewsConfigLoadError';
import { prepareDocument } from '../workspaceEngine';
import type {
  ConfiguredReviewRule,
  ReviewsConfigLoader,
  ReviewsConfigLoaderOptions,
  ReviewsConfigSnapshot,
} from './type';

export type {
  ConfiguredReviewRule,
  ReviewsConfigLoader,
  ReviewsConfigLoaderOptions,
  ReviewsConfigSnapshot,
} from './type';

const EMPTY_REVISION = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function joinPath(base: string, ...segments: readonly string[]): string {
  const trimmed = base.replace(/\/+$/u, '');
  return [trimmed, ...segments.map((segment) => segment.replace(/^\/+|\/+$/gu, ''))].join('/');
}

/**
 * Candidate config paths in ascending precedence order (later overrides earlier):
 * scope order: home -> workspace root -> workspace private
 * filename order within each scope: vibe-lint -> po-lint -> po-review
 */
export function reviewConfigCandidatePaths(cwd: string, homeDirectory?: string): readonly string[] {
  const paths: string[] = [];
  if (homeDirectory && homeDirectory.length > 0) {
    paths.push(
      joinPath(homeDirectory, '.vibe-lint', 'config.yaml'),
      joinPath(homeDirectory, '.po-lint', 'config.yaml'),
      joinPath(homeDirectory, '.po-review', 'config.yaml'),
    );
  }
  paths.push(
    joinPath(cwd, 'vibe-lint.config.yaml'),
    joinPath(cwd, 'po-lint.config.yaml'),
    joinPath(cwd, 'po-review.config.yaml'),
    joinPath(cwd, '.vibe-lint', 'config.yaml'),
    joinPath(cwd, '.po-lint', 'config.yaml'),
    joinPath(cwd, '.po-review', 'config.yaml'),
  );
  return paths;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readCandidate(
  fs: FileSystem,
  filePath: string,
  signal: AbortSignal,
): Promise<{ exists: false } | { exists: true; fingerprint: string; text: string }> {
  const text = await readTextIfExists(fs, filePath, withAbortSignal(signal, BACKGROUND_CONTEXT));
  signal.throwIfAborted();
  if (text === undefined) return { exists: false };
  return {
    exists: true,
    fingerprint: `${text.length}:${await sha256Hex(text)}`,
    text,
  };
}

function canonicalRulesJson(rules: Readonly<Record<string, ConfiguredReviewRule>>): string {
  const sorted: Record<string, ConfiguredReviewRule> = {};
  for (const id of Object.keys(rules).sort()) sorted[id] = rules[id]!;
  return JSON.stringify(sorted);
}

/**
 * Pure YAML data-only loader for `reviews:` rules.
 * Never imports or executes code-lint plugins or rigs.
 */
export function createReviewsConfigLoader(
  options: ReviewsConfigLoaderOptions,
  prepare = prepareDocument,
): ReviewsConfigLoader {
  const candidates = reviewConfigCandidatePaths(options.cwd, options.homeDirectory);
  let epoch = 0;
  let lastFingerprint: string | undefined;
  let cachedSnapshot: ReviewsConfigSnapshot | undefined;
  let lastValidSnapshot: ReviewsConfigSnapshot | undefined;

  function scanForEpoch(lookupEpoch: number) {
    return Effect.gen(function* () {
      const entries = yield* Effect.forEach(
        candidates,
        (filePath) =>
          Effect.tryPromise({
            try: async (signal) => ({ path: filePath, ...(await readCandidate(options.fs, filePath, signal)) }),
            catch: (cause) => new ReviewsConfigLoadError({ cause }),
          }),
        { concurrency: 3 },
      );
      const combinedFingerprint = entries
        .map((entry) => `${entry.path}:${entry.exists ? entry.fingerprint : 'absent'}`)
        .join('|');
      if (lookupEpoch === epoch && cachedSnapshot !== undefined && lastFingerprint === combinedFingerprint) {
        return cachedSnapshot;
      }

      const snapshot = yield* Effect.tryPromise({
        try: async (): Promise<ReviewsConfigSnapshot> => {
          const merged: Record<string, ConfiguredReviewRule> = {};
          const disabled = new Set<string>();
          let hasCodeLintKeys = false;
          for (const file of entries) {
            if (!file.exists) continue;
            const document = prepare(file.path, file.text);
            hasCodeLintKeys ||= document.hasCodeLintKeys;
            for (const [id, rule] of document.rules) {
              if (rule === 'off') {
                disabled.add(id);
                delete merged[id];
              } else {
                disabled.delete(id);
                merged[id] = rule;
              }
            }
          }

          const ruleCount = Object.keys(merged).length;
          const policyRevision = ruleCount === 0 ? EMPTY_REVISION : await sha256Hex(canonicalRulesJson(merged));
          return {
            status: ruleCount === 0 ? 'none' : 'loaded',
            policyReadable: true,
            policyRevision,
            rules: merged,
            ...(disabled.size ? { disabledRuleIds: [...disabled] } : {}),
            hasCodeLintKeys,
          };
        },
        catch: (cause) => new ReviewsConfigLoadError({ cause }),
      });
      if (lookupEpoch === epoch) {
        lastFingerprint = combinedFingerprint;
        cachedSnapshot = snapshot;
        lastValidSnapshot = snapshot;
      }
      return snapshot;
    }).pipe(
      Effect.catch((error) =>
        Effect.sync((): ReviewsConfigSnapshot => {
          const reason = error.cause instanceof Error ? error.cause.message : String(error.cause);
          const snapshot: ReviewsConfigSnapshot =
            lastValidSnapshot !== undefined
              ? {
                  status: 'stale-last-good',
                  policyReadable: false,
                  policyRevision: lastValidSnapshot.policyRevision,
                  rules: lastValidSnapshot.rules,
                  hasCodeLintKeys: lastValidSnapshot.hasCodeLintKeys,
                  warning: `Review rules could not be reloaded (${reason}). Showing last valid rules for inspection only; guarded effects are blocked until config is readable.`,
                  error: reason,
                }
              : {
                  status: 'unavailable',
                  policyReadable: false,
                  policyRevision: EMPTY_REVISION,
                  rules: {},
                  hasCodeLintKeys: false,
                  warning: `Review rules could not be read (${reason}). Guarded effects are blocked until config is readable.`,
                  error: reason,
                };
          if (lookupEpoch === epoch) {
            cachedSnapshot = snapshot;
            lastFingerprint = undefined;
          }
          return snapshot;
        }),
      ),
    );
  }

  // Share only pending scans. Every subsequent load fingerprints the disk again.
  const inflight = Effect.runSync(Cache.make({ capacity: 1, timeToLive: 0, lookup: scanForEpoch }));
  return {
    invalidate() {
      epoch += 1;
      lastFingerprint = undefined;
      cachedSnapshot = undefined;
    },
    async load(signal) {
      while (true) {
        signal?.throwIfAborted();
        const currentEpoch = epoch;
        try {
          const snapshot = await Effect.runPromise(Cache.get(inflight, currentEpoch), { signal });
          signal?.throwIfAborted();
          if (currentEpoch === epoch) return snapshot;
        } catch (error) {
          signal?.throwIfAborted();
          throw error;
        }
      }
    },
  };
}
