import { parseLineAnchor } from '@agimon-ai/po-hashline';
import { Effect, Schema } from 'effect';

import { ReviewFailure } from '../../dataTypes/reviewErrors';
import { reviewCheckpointSchema } from '../../schemas/reviewState';
import type { EvalResult, Violation } from '../../types/vibeLint';
import { createBoundaryTracker } from '../boundaryTracker';
import { MAX_FILES } from '../lintCore/limits';
import { acquirePermit, createReviewLimiter, reviewIO, runReview, scopedCall } from '../reviewLimiter';
import { createWorkspaceEngine } from '../workspaceEngine';
import type {
  CurrentFinding,
  PreparedReview,
  ReviewCheckpoint,
  ReviewFile,
  ReviewState,
  ReviewStateOptions,
  SessionReviewState,
} from './type';

/** Synchronous bookkeeping only. File contents and build evidence use SHA-256. */
const fingerprint = (value: unknown) => {
  const text = JSON.stringify(value);
  const lanes = new Uint32Array(8).fill(0x811c9dc5);
  for (let i = 0; i < text.length; i++) {
    const lane = i % lanes.length;
    lanes[lane] = Math.imul(lanes[lane] ^ text.charCodeAt(i), 0x01000193);
  }
  return Array.from(lanes, (n) => n.toString(16).padStart(8, '0')).join('');
};
const foldKey = ({ file, ruleId, anchor, message }: Violation) => {
  if (anchor) {
    try {
      return fingerprint([file, ruleId, 'line', parseLineAnchor(anchor).hash]);
    } catch {
      // A malformed restored anchor is no more specific than a file-level finding.
    }
  }
  return fingerprint([file, ruleId, 'message', message]);
};
const forFiles = (result: EvalResult, selected: ReviewFile[]): EvalResult => {
  const paths = new Set(selected.map((file) => file.path));
  const subset = {
    ...result,
    filesReviewed: [...paths],
    violations: result.violations.filter((item) => paths.has(item.file)),
  };
  if (result.failedFiles) {
    subset.failedFiles = result.failedFiles.filter((file) => paths.has(file));
    if (!subset.failedFiles.length) {
      delete subset.failedFiles;
      delete subset.degraded;
      delete subset.degradedReason;
      subset.summary = subset.violations.length
        ? `Found ${subset.violations.length} violation(s).`
        : 'No violations found.';
    }
  }
  return subset;
};
const failed = (result: EvalResult, path: string) => result.failedFiles?.includes(path) ?? result.degraded === true;

/** A persisted result without `appliedRules`: the rule set is large, repeats per result, and nothing restores it. */
const persisted = (result: EvalResult): EvalResult => {
  const { appliedRules: _appliedRules, ...rest } = result;
  return structuredClone(rest);
};
/**
 * Checkpoints written before fixed-length invalidation grew `configFingerprint` by ':invalidated' per invalidation,
 * past the schema limit; such a file still restores as needing review.
 */
const normalizeLegacy = (value: unknown): unknown => {
  if (!value || typeof value !== 'object') return value;
  const fix = (file: unknown) =>
    file && typeof file === 'object' && typeof (file as ReviewFile).configFingerprint === 'string'
      ? (file as ReviewFile).configFingerprint.includes(':invalidated')
        ? { ...(file as ReviewFile), configFingerprint: fingerprint((file as ReviewFile).configFingerprint) }
        : file
      : file;
  const raw = value as { files?: unknown; results?: unknown };
  return {
    ...raw,
    ...(Array.isArray(raw.files) ? { files: raw.files.map(fix) } : {}),
    ...(Array.isArray(raw.results)
      ? {
          results: raw.results.map((item: { files?: unknown }) =>
            item && typeof item === 'object' && Array.isArray(item.files)
              ? { ...item, files: item.files.map(fix) }
              : item,
          ),
        }
      : {}),
  };
};

export function createSessionReviewState(options: ReviewStateOptions): SessionReviewState {
  const batchKey = (file: ReviewFile) => {
    const unmatched = file.boundaryId === file.path && file.boundaryName === undefined;
    return JSON.stringify([
      file.configRoot,
      unmatched,
      unmatched ? options.path.dirname(file.path) : file.boundaryId,
      file.configFingerprint,
    ]);
  };

  const files = new Map<string, ReviewFile>();
  const tracker = createBoundaryTracker();
  type Outcome = { result: EvalResult; files: ReviewFile[] };
  const jobs = new Set<Promise<Outcome[]>>();
  const results = new Map<string, Outcome>();
  const delivered = new Set<string>();
  const folded = new Set<string>();
  const requested = new Set<string>();
  /** When each path's current version started reviewing; files themselves stay persisted without it. */
  const since = new Map<string, number>();
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  let epoch = new AbortController();
  let lastReviewAt: number | undefined;
  let settling: Promise<EvalResult[]> | undefined;
  const reset = () => {
    epoch.abort();
    epoch = new AbortController();
    settling = undefined;
    tracker.reset();
    since.clear();
  };
  const changed = () => {
    if (!signal.aborted) options.onChange?.();
  };
  const retireRecoveredFailures = () => {
    for (const [key, item] of results) {
      if (!item.result.degraded) continue;
      const unresolved = item.files.filter((old) => {
        const now = files.get(old.path);
        return (
          now?.status !== 'reviewed' ||
          now.reviewedHash !== old.contentHash ||
          now.contentHash !== old.contentHash ||
          now.configFingerprint !== old.configFingerprint
        );
      });
      if (unresolved.length === item.files.length) continue;
      if (!unresolved.length) {
        results.delete(key);
        delivered.delete(key);
      } else {
        // Keep the original delivery identity for any portion that still needs a review.
        item.files = unresolved;
        item.result = forFiles(item.result, unresolved);
      }
    }
  };
  const record = (result: EvalResult, snapshot: ReviewFile[], explicit = false) => {
    const outcomes: Outcome[] = [];
    retireRecoveredFailures();
    lastReviewAt = Date.now();
    // A failure is separately retryable. Its recovery must never retire a successful sibling's findings.
    for (const status of ['reviewed', 'failed']) {
      const subset = snapshot.filter((file) => file.status === status);
      if (!subset.length) continue;
      const portion = forFiles(result, subset);
      outcomes.push({ result: portion, files: subset });
      if (!portion.degraded && !portion.violations.length) continue;
      const key = fingerprint([subset.map((file) => [file.path, file.contentHash, file.configFingerprint]), portion]);
      results.set(key, { result: structuredClone(portion), files: structuredClone(subset) });
      if (explicit) delivered.add(key);
      if (results.size > 200) {
        const oldest = results.keys().next().value!;
        results.delete(oldest);
        delivered.delete(oldest);
      }
    }
    changed();
    return outcomes;
  };
  /** Keep the original delivery identity when just one sibling becomes stale. */
  const current = () => {
    const kept: [string, Outcome][] = [];
    for (const [key, item] of results) {
      const valid = item.files.filter((old) => {
        const now = files.get(old.path);
        return now?.contentHash === old.contentHash && now.configFingerprint === old.configFingerprint;
      });
      if (!valid.length) continue;
      const result = valid.length === item.files.length ? item.result : forFiles(item.result, valid);
      if (result.degraded || result.violations.length) kept.push([key, { result, files: valid }]);
    }
    return kept;
  };
  const review = Effect.fn('Lint.reviewBatch')(function* (
    selected: ReviewFile[],
    parent: AbortSignal,
    drain: Map<string, unknown>,
  ) {
    const outcomes: Outcome[] = [];
    const owners = new Map(selected.map((file) => [file.path, file]));
    const snapshot = selected.map((file) => ({ ...file }));
    const live = (old: ReviewFile) => {
      const file = files.get(old.path);
      return !parent.aborted &&
        file === owners.get(old.path) &&
        file?.status === 'reviewing' &&
        file.generation === old.generation &&
        file.contentHash === old.contentHash &&
        file.configFingerprint === old.configFingerprint
        ? file
        : undefined;
    };
    // Re-read before dispatch and again before committing. Never mutate a replacement ledger entry.
    const unchanged = () =>
      Effect.gen(function* () {
        const hashes = yield* Effect.forEach(
          snapshot,
          (old) =>
            live(old)
              ? reviewIO(() => options.hash(old.path)).pipe(Effect.catch((error) => Effect.succeed(error)))
              : Effect.undefined,
          { concurrency: 8 },
        );
        const ready: ReviewFile[] = [];
        for (const [index, hash] of hashes.entries()) {
          const old = snapshot[index];
          if (hash instanceof Error) {
            const file = live(old);
            if (file) {
              file.status = 'failed';
              delete file.reviewedHash;
              outcomes.push(
                ...record(
                  {
                    filesReviewed: [old.path],
                    violations: [],
                    summary: 'Review failed.',
                    degraded: true,
                    degradedReason: hash.message,
                  },
                  [file],
                ),
              );
            }
            continue;
          }
          const file = live(old);
          if (!file) continue;
          // A replacement belongs to its writer. Only a new attributed edit can queue it here.
          if (hash !== old.contentHash) files.delete(old.path);
          else ready.push(old);
        }
        return ready;
      });
    let prepared: PreparedReview | undefined;
    const dispatchBatch = Effect.gen(function* () {
      if (options.prepare)
        prepared = yield* scopedCall(parent, (signal) =>
          options.prepare!(
            snapshot.map((file) => file.path),
            signal,
            drain,
          ),
        );
      const requestSignal = AbortSignal.any([parent, AbortSignal.timeout(prepared?.timeoutMs ?? options.timeoutMs)]);
      if (!prepared) {
        yield* acquirePermit(options.local, requestSignal);
        yield* acquirePermit(options.global, requestSignal);
      }
      const ready = yield* unchanged();
      const paths = ready.filter(live).map((file) => file.path);
      if (!paths.length) return undefined;
      if (!prepared && !options.review) return yield* new ReviewFailure({ message: 'Missing lint review callback.' });
      const answer = yield* scopedCall(requestSignal, (signal) =>
        prepared ? prepared.review(paths, signal) : options.review!(paths, signal),
      );
      if (requestSignal.aborted) return yield* new ReviewFailure({ message: String(requestSignal.reason) });
      return answer;
    });
    const result = yield* Effect.scoped(dispatchBatch).pipe(
      Effect.catch((error) =>
        Effect.succeed<EvalResult>({
          filesReviewed: snapshot.map((file) => file.path),
          violations: [],
          summary: 'Review failed.',
          degraded: true,
          degradedReason: error.message,
        }),
      ),
    );
    if (!result) return outcomes;
    const verified = yield* unchanged();
    // No awaits between the final version fences and the ledger update.
    const accepted: ReviewFile[] = [];
    for (const old of verified) {
      const file = live(old);
      if (!file) continue;
      if (!result.filesReviewed.includes(old.path) && !failed(result, old.path)) {
        file.status = 'pending';
        continue;
      }
      if (prepared?.reviewerPlan) file.reviewerPlan = prepared.reviewerPlan;
      file.configFingerprint = prepared?.fingerprints.get(old.path) ?? old.configFingerprint;
      file.status = failed(result, file.path) ? 'failed' : 'reviewed';
      if (file.status === 'reviewed') file.reviewedHash = old.contentHash;
      else delete file.reviewedHash;
      accepted.push(file);
    }
    if (accepted.length) outcomes.push(...record(result, accepted));
    return outcomes;
  });

  const dispatch = (selected: ReviewFile[]) => {
    if (!selected.length || signal.aborted) return;
    const parent = AbortSignal.any([signal, epoch.signal]);
    const drain = new Map<string, unknown>();
    const groups = new Map<string, ReviewFile[]>();
    const batches: ReviewFile[][] = [];
    const startedAt = Date.now();
    // Claim every version synchronously so a concurrent settle cannot schedule it twice.
    const claimed: ReviewFile[] = selected.map((file) => ({ ...file, status: 'reviewing' as const }));
    for (const file of claimed) {
      files.set(file.path, file);
      const key = batchKey(file);
      let group = groups.get(key);
      if (!group || group.length === MAX_FILES) {
        group = [];
        groups.set(key, group);
        batches.push(group);
      }
      group.push(file);
      since.set(file.path, startedAt);
    }
    const run = async () => {
      try {
        const results = await runReview(
          Effect.forEach(batches, (batch) => review(batch, parent, drain), { concurrency: 8 }),
          options.invocation,
          parent,
        );
        return results.flat();
      } catch (error) {
        if (parent.aborted) return [];
        throw error;
      }
    };
    const job = run().finally(() => {
      jobs.delete(job);
      for (const file of claimed) {
        if (files.get(file.path) !== file) continue;
        if (!parent.aborted && file.status === 'reviewing') file.status = 'pending';
        if (file.status !== 'reviewing') since.delete(file.path);
      }
      changed();
    });
    jobs.add(job);
    // Eager dispatch can finish before the first waiter. Its versions stay pending on interruption.
    void job.catch(async (error: unknown) => {
      const kind = error instanceof Error ? error.name : typeof error;
      await options.invocation?.runExit(
        Effect.logWarning(`Background lint review failed (${kind}); unfinished files remain pending.`),
      );
      // Only the eager observer has no results. Settle callers still await the original job.
      return [];
    });
    changed();
  };
  const pending = () => [...files.values()].filter((file) => file.status === 'pending' || file.status === 'failed');
  const state: SessionReviewState = {
    track(file, mode) {
      state.trackMany([file], mode);
    },
    trackMany(edits, mode) {
      signal.throwIfAborted();
      const latest = new Map(edits.map((file) => [file.path, file]));
      const additions = [...latest.keys()].filter((path) => !files.has(path));
      if (files.size + additions.length > 1000) throw new Error('The review file ledger is full (1000 files).');
      const eager = new Set<string>();
      for (const file of latest.values()) {
        const current = files.get(file.path);
        if (
          current?.contentHash === file.contentHash &&
          current.configFingerprint === file.configFingerprint &&
          current.boundaryId === file.boundaryId &&
          current.configRoot === file.configRoot
        )
          continue;
        const next: ReviewFile = { ...file, generation: (current?.generation ?? 0) + 1, status: 'pending' };
        files.set(file.path, next);
        since.delete(file.path);
        if (mode !== 'queue-only') {
          const previous = tracker.track(batchKey(next));
          if (previous) eager.add(previous);
        }
      }
      if (eager.size) dispatch(pending().filter((file) => eager.has(batchKey(file))));
      changed();
    },
    async settle(callerSignal, reviewerPlan) {
      signal.throwIfAborted();
      callerSignal?.throwIfAborted();
      if (!settling) {
        const selected = pending();
        // A live selection change invalidates coverage even without a file edit or session restart.
        if (reviewerPlan) {
          for (const file of files.values()) {
            if (file.status === 'reviewed' && file.reviewerPlan !== reviewerPlan) selected.push(file);
          }
        }
        dispatch(selected);
        // A caller owns only its wait, never the underlying session work.
        const shared = Promise.all(jobs)
          .then((completed) =>
            completed.flat().flatMap((outcome) => {
              // Other batches may still have been running when these files finished.
              const valid = outcome.files.filter(
                (file) => files.get(file.path) === file && (file.status === 'reviewed' || file.status === 'failed'),
              );
              return valid.length ? [forFiles(outcome.result, valid)] : [];
            }),
          )
          .finally(() => {
            if (settling === shared) settling = undefined;
          });
        settling = shared;
      }
      const shared = settling;
      return callerSignal
        ? runReview(
            reviewIO(() => shared),
            options.invocation,
            callerSignal,
          )
        : shared;
    },
    async join() {
      await Promise.allSettled([...jobs, ...(settling ? [settling] : [])]);
    },
    acceptExplicit(snapshot, result, previous) {
      signal.throwIfAborted();
      const accepted: ReviewFile[] = [];
      for (const old of snapshot) {
        if (!result.filesReviewed.includes(old.path) && !result.failedFiles?.includes(old.path)) continue;
        const current = files.get(old.path);
        // A new policy may legitimately supersede the one recorded before this explicit check.
        const expected = previous?.get(old.path) ?? old;
        if (
          current &&
          (current.generation !== old.generation ||
            current.contentHash !== old.contentHash ||
            current.configFingerprint !== expected.configFingerprint)
        )
          continue;
        if (!current && old.generation !== 0) continue;
        const updated: ReviewFile = {
          ...old,
          status: failed(result, old.path) ? 'failed' : 'reviewed',
          generation: old.generation + 1,
        };
        if (updated.status === 'reviewed') updated.reviewedHash = old.contentHash;
        else delete updated.reviewedHash;
        files.set(old.path, updated);
        accepted.push(updated);
      }
      if (accepted.length) record(result, accepted, true);
    },
    checkpoint() {
      // Only findings still in force restore; superseded and clean results are history nothing reads back.
      const kept = current();
      return {
        version: 1,
        files: structuredClone([...files.values()]),
        results: kept.map(([key, value]) => ({
          key,
          result: persisted(value.result),
          files: structuredClone(value.files),
        })),
        delivered: kept.flatMap(([key]) => (delivered.has(key) ? [key] : [])),
        folded: [...folded].slice(-2000),
        requested: [...requested],
        ...(lastReviewAt === undefined ? {} : { lastReviewAt }),
      };
    },
    restore(value) {
      const parsed = Schema.decodeUnknownResult(reviewCheckpointSchema)(normalizeLegacy(value));
      if (parsed._tag === 'Failure') throw new Error('The persisted lint review checkpoint is invalid.');
      const checkpoint: ReviewCheckpoint = parsed.success;
      reset();
      files.clear();
      for (const raw of checkpoint.files.slice(0, 1000)) {
        if (
          !raw ||
          typeof raw.path !== 'string' ||
          typeof raw.contentHash !== 'string' ||
          typeof raw.configRoot !== 'string' ||
          typeof raw.boundaryId !== 'string' ||
          typeof raw.configFingerprint !== 'string'
        )
          continue;
        files.set(raw.path, {
          ...raw,
          generation: Number.isSafeInteger(raw.generation) ? raw.generation + 1 : 1,
          status: raw.status === 'reviewed' ? 'reviewed' : 'pending',
        });
      }
      results.clear();
      delivered.clear();
      for (const item of checkpoint.results)
        results.set(item.key, { result: persisted(item.result as EvalResult), files: item.files });
      folded.clear();
      for (const key of checkpoint.folded ?? []) folded.add(key);
      for (const key of checkpoint.delivered) delivered.add(key);
      retireRecoveredFailures();
      // Legacy followUps and pauseNotified fields are ignored on read; po-review owns round tracking.
      requested.clear();
      for (const key of checkpoint.requested ?? []) requested.add(key);
      lastReviewAt = checkpoint.lastReviewAt;
      changed();
    },
    markFolded(violations) {
      for (const violation of violations) folded.add(foldKey(violation));
    },
    takeUnfolded(warningLimit) {
      const selected: EvalResult[] = [];
      const claimed = new Set<string>();
      const covered: string[] = [];
      for (const [key, { result }] of current()) {
        if (result.degraded) continue;
        let hasError = false;
        let survivingError = false;
        const violations = result.violations.filter((item) => {
          if (item.severity === 'off' || (item.severity === 'warn' && warningLimit <= 0)) return false;
          const id = foldKey(item);
          if (item.severity === 'error') {
            if (delivered.has(key)) return false;
            hasError = true;
            // A previous version's fold must not silence settle for this version.
            if (folded.has(id)) survivingError = true;
          }
          if (folded.has(id) || claimed.has(id)) return false;
          claimed.add(id);
          if (item.severity === 'warn') warningLimit--;
          return true;
        });
        if (violations.length) selected.push(structuredClone({ ...result, violations }));
        if (hasError && !survivingError) covered.push(key);
      }
      for (const id of claimed) folded.add(id);
      if (covered.length) state.acknowledge(covered);
      return selected;
    },
    consumeFindings() {
      return current()
        .filter(([key]) => !delivered.has(key))
        .map(([key, item]) => ({ key, result: structuredClone(item.result) }));
    },
    findings(): CurrentFinding[] {
      return current().map(([key, item]) => ({
        key,
        result: structuredClone(item.result),
        delivered: delivered.has(key),
      }));
    },
    acknowledge(keys) {
      for (const key of keys) delivered.add(key);
      changed();
    },
    request(keys) {
      for (const key of keys) requested.add(key);
      // Bounded like the persisted schema; the oldest asks fall off first.
      for (const key of requested) {
        if (requested.size <= 2000) break;
        requested.delete(key);
      }
      changed();
    },
    requested: () => requested,
    status() {
      return {
        files: [...files.values()].map((file) => {
          const startedAt = file.status === 'reviewing' ? since.get(file.path) : undefined;
          return structuredClone(startedAt === undefined ? file : { ...file, startedAt });
        }),
        queued: options.local.status().queued,
        inFlight: jobs.size,
        ...(lastReviewAt === undefined ? {} : { lastReviewAt }),
      };
    },
    suspend() {
      reset();
      for (const file of files.values()) {
        if (file.status === 'reviewing') file.status = 'pending';
      }
      changed();
    },
    invalidate() {
      reset();
      for (const file of files.values()) {
        file.status = 'pending';
        file.generation += 1;
        // Fixed length: appending a marker per invalidation grew every checkpoint without bound.
        file.configFingerprint = fingerprint([file.configFingerprint, 'invalidated']);
      }
      changed();
    },
    forget(path) {
      if (!files.delete(path)) return;
      since.delete(path);
      changed();
    },
    dispose() {
      controller.abort(new Error('Review session disposed.'));
      tracker.reset();
      files.clear();
      results.clear();
      delivered.clear();
      folded.clear();
      requested.clear();
      since.clear();
    },
  };
  return state;
}

export function createReviewState(): ReviewState {
  const sessions = new Map<string, SessionReviewState>();
  const local = createReviewLimiter();
  return {
    engine: createWorkspaceEngine(),
    local,
    attach(options) {
      sessions.get(options.sessionId)?.dispose();
      const state = createSessionReviewState({ ...options, local });
      const dispose = state.dispose.bind(state);
      state.dispose = () => {
        dispose();
        if (sessions.get(options.sessionId) === state) sessions.delete(options.sessionId);
      };
      sessions.set(options.sessionId, state);
      return state;
    },
    dispose() {
      for (const state of sessions.values()) state.dispose();
      sessions.clear();
    },
  };
}
