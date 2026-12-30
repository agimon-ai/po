import { Effect, Path } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createReviewLimiter } from '../../src/services/reviewLimiter';
import { createReviewSemaphore } from '../../src/services/reviewSemaphore';
import { createReviewState, createSessionReviewState } from '../../src/services/reviewState';
import type { ReviewStateOptions } from '../../src/services/reviewState/type';
import type { EvalResult } from '../../src/types/vibeLint';

const signal = () => new AbortController().signal;
const clean = (files: string[]): EvalResult => ({ filesReviewed: files, summary: 'clean', violations: [] });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
function fixture(review = vi.fn(async (files: string[]) => clean(files))) {
  const hashes = new Map<string, string>();
  const local = createReviewLimiter();
  local.register('workspace', 3);
  const options: ReviewStateOptions = {
    path: Effect.runSync(Effect.provide(Path.Path, Path.layer)),
    sessionId: 'session',
    timeoutMs: 1000,
    local,
    global: createReviewLimiter(),
    signal: signal(),
    review,
    hash: async (file) => hashes.get(file)!,
  };
  const state = createSessionReviewState(options);
  const track = (file: string, boundary = 'A', hash = file) => {
    hashes.set(file, hash);
    state.track({ path: file, boundaryId: boundary, configRoot: '/', configFingerprint: 'config', contentHash: hash });
  };
  return { state, options, track, hashes, review };
}

describe('review admission', () => {
  it('removes an aborted waiter, releases once, and applies the smallest global limit', async () => {
    const limiter = createReviewLimiter();
    const unregister = limiter.register('one', 1);
    limiter.register('two', 3);
    const first = await limiter.acquire(signal());
    const abort = new AbortController();
    const waiting = limiter.acquire(abort.signal);
    abort.abort(new Error('cancelled'));
    await expect(waiting).rejects.toThrow('cancelled');
    expect(limiter.status()).toEqual({ active: 1, queued: 0, limit: 1 });
    first.release();
    first.release();
    expect(limiter.status().active).toBe(0);
    unregister();
    expect(limiter.status().limit).toBe(3);
  });

  it('never exceeds a lowered live limit', async () => {
    const semaphore = createReviewSemaphore(2);
    const one = await semaphore.acquire(signal());
    const two = await semaphore.acquire(signal());
    semaphore.setLimit(1);
    const next = semaphore.acquire(signal());
    one.release();
    expect(semaphore.active).toBe(1);
    expect(semaphore.queued).toBe(1);
    two.release();
    (await next).release();
    expect(semaphore.active).toBe(0);
  });

  it('preserves FIFO order across middle cancellations, live raises, and queue cap', async () => {
    const semaphore = createReviewSemaphore(1);
    const first = await semaphore.acquire(signal());
    const order: string[] = [];
    const cancelled = new AbortController();
    const second = semaphore.acquire(signal()).then((permit) => {
      order.push('second');
      return permit;
    });
    const aborted = semaphore.acquire(cancelled.signal);
    const third = semaphore.acquire(signal()).then((permit) => {
      order.push('third');
      return permit;
    });
    cancelled.abort(new Error('middle cancelled'));
    await expect(aborted).rejects.toThrow('middle cancelled');
    semaphore.setLimit(2);
    const held = await second;
    expect(order).toEqual(['second']);
    first.release();
    const last = await third;
    expect(order).toEqual(['second', 'third']);
    held.release();
    last.release();
    expect(semaphore.active).toBe(0);
    expect(semaphore.queued).toBe(0);

    const bounded = createReviewSemaphore(1);
    const root = await bounded.acquire(signal());
    const waitSignal = new AbortController();
    const waiters = Array.from({ length: 128 }, () => bounded.acquire(waitSignal.signal));
    await expect(bounded.acquire(signal())).rejects.toThrow('The review queue is full.');
    waitSignal.abort(new Error('clear'));
    await Promise.allSettled(waiters);
    root.release();
    expect(bounded.active).toBe(0);
    expect(bounded.queued).toBe(0);
  });
});

describe('folded findings', () => {
  const warning = { file: 'a', ruleId: 'rule', severity: 'warn' as const, message: 'warning' };
  const error = { ...warning, severity: 'error' as const, anchor: '1#abc', line: 1 };

  it('claims all errors and ten warnings at a time without changing the review list', async () => {
    const { state, track, review, options } = fixture();
    const warnings = Array.from({ length: 12 }, (_, i) => ({ ...warning, message: String(i) }));
    const violations = [...warnings, error, { ...error, anchor: '2#abc', line: 2 }];
    review.mockResolvedValueOnce({ ...clean(['a']), violations });
    track('a');
    await state.settle();
    const calls = await Promise.all([1, 2].map(async () => state.takeUnfolded(10)));
    expect(calls[0][0].violations).toEqual([...warnings.slice(0, 10), error]);
    expect(calls[1][0].violations).toEqual(warnings.slice(10));
    expect(state.consumeFindings()).toEqual([]);
    expect(state.findings()[0].result.violations).toEqual(violations);
    const restored = createSessionReviewState(options);
    restored.restore(state.checkpoint());
    expect(restored.takeUnfolded(10)).toEqual([]);
  });

  it('keeps a moved error pending for settle without folding it again', async () => {
    const { state, track, review } = fixture();
    review.mockResolvedValueOnce({ ...clean(['a']), violations: [error] });
    track('a');
    await state.settle();
    expect(state.takeUnfolded(0)[0].violations).toEqual([error]);
    const moved = { ...error, anchor: '3#abc', line: 3, message: 'reworded' };
    const next = { ...error, anchor: '1#def' };
    review.mockResolvedValueOnce({ ...clean(['a']), violations: [moved, next] });
    track('a', 'A', 'edited');
    await state.settle();
    expect(state.takeUnfolded(10)[0].violations).toEqual([next]);
    expect(state.takeUnfolded(10)).toEqual([]);
    expect(state.consumeFindings()).toHaveLength(1);
  });

  it('loads legacy state and folds only warnings not explicitly shown, even on delivered results', async () => {
    const { state, track, review } = fixture();
    const other = { ...warning, ruleId: 'other' };
    review.mockResolvedValueOnce({ ...clean(['a']), violations: [error, warning, other] });
    track('a');
    await state.settle();
    state.acknowledge(state.consumeFindings().map(({ key }) => key));
    const legacy = state.checkpoint();
    delete legacy.folded;
    state.restore(legacy);
    state.markFolded([warning]);
    expect(state.takeUnfolded(10)[0].violations).toEqual([other]);
    expect(state.takeUnfolded(10)).toEqual([]);
  });

  it('saves at most 2,000 folded keys', () => {
    const { state } = fixture();
    state.markFolded(Array.from({ length: 2001 }, (_, i) => ({ ...warning, message: String(i) })));
    const saved = state.checkpoint();
    expect(saved.folded).toHaveLength(2000);
    state.restore(saved);
    expect(state.checkpoint().folded).toEqual(saved.folded);
  });
});

describe('versioned boundary review', () => {
  it('collects interleaved edits and latest versions before dispatching eager batches', async () => {
    const { state, hashes, review } = fixture();
    const edit = (path: string, contentHash = path) => {
      hashes.set(path, contentHash);
      return { path, boundaryId: path, configRoot: '/', configFingerprint: 'config', contentHash };
    };
    state.trackMany([edit('/a/1'), edit('/b/1'), edit('/a/2'), edit('/a/1', 'latest')]);
    await state.join();
    expect(review.mock.calls.map(([files]) => files)).toEqual(expect.arrayContaining([['/a/1', '/a/2'], ['/b/1']]));
    expect(review).toHaveBeenCalledTimes(2);
    expect(state.status().files.find((file) => file.path === '/a/1')?.reviewedHash).toBe('latest');
  });

  it('splits oversized groups before preparation and shares a single drain across batches', async () => {
    const { state, options, track } = fixture();
    options.invocation = { runExit: Effect.runPromiseExit };
    const drains = new Set<Map<string, unknown>>();
    const sizes: number[] = [];
    options.prepare = async (files, _signal, drain) => {
      drains.add(drain);
      sizes.push(files.length);
      return {
        timeoutMs: 1000,
        fingerprints: new Map(),
        review: async (ready) => {
          expect(options.local.status().active).toBe(0);
          return clean(ready);
        },
      };
    };
    for (let index = 0; index < 257; index++) track(`${index}`);
    await state.settle();
    expect(sizes).toEqual([256, 1]);
    expect(drains.size).toBe(1);
    expect(state.status().files.filter((file) => file.status === 'reviewed')).toHaveLength(257);
  });

  it('keeps successful findings after a partial retry, sibling edit, and checkpoint restore', async () => {
    const violation = { file: 'a', ruleId: 'rule', severity: 'error' as const, message: 'fix this' };
    const { state, track, options, review } = fixture();
    review.mockResolvedValueOnce({
      ...clean(['a', 'b', 'c']),
      degraded: true,
      failedFiles: ['c'],
      violations: [violation],
    });
    track('a');
    track('b');
    track('c');
    await state.settle();
    expect(state.status().files.map((file) => file.status)).toEqual(['reviewed', 'reviewed', 'failed']);
    await state.settle();
    expect(review.mock.calls.map(([files]) => files)).toEqual([['a', 'b', 'c'], ['c']]);
    track('b', 'A', 'edited');
    const restored = createSessionReviewState(options);
    restored.restore(state.checkpoint());
    expect(restored.consumeFindings().map(({ result }) => result.violations)).toEqual([[violation]]);
    expect(restored.consumeFindings()[0].result.filesReviewed).toEqual(['a']);
  });

  it('does not allow cancellation of the first waiter to cancel a shared settlement', async () => {
    const started = deferred<void>();
    const finish = deferred<void>();
    const { state, track, review } = fixture();
    review.mockImplementation(async (files) => {
      started.resolve();
      await finish.promise;
      return clean(files);
    });
    track('a');
    const controller = new AbortController();
    const first = state.settle(controller.signal);
    const second = state.settle();
    await started.promise;
    controller.abort(new Error('leaving'));
    await expect(first).rejects.toThrow('leaving');
    finish.resolve();
    expect(await second).toEqual([clean(['a'])]);
    expect(state.status().files[0].status).toBe('reviewed');
  });

  it('records only accepted versions from an explicit mixed result', () => {
    const { state, track } = fixture();
    track('a');
    track('b');
    track('c');
    const snapshot = state.status().files;
    track('c', 'A', 'edited');
    state.acceptExplicit(snapshot, {
      ...clean(['a', 'b', 'c']),
      degraded: true,
      failedFiles: ['b'],
      violations: ['a', 'c'].map((file) => ({ file, ruleId: 'rule', severity: 'error', message: 'fix' })),
    });
    expect(state.status().files.map((file) => file.status)).toEqual(['reviewed', 'failed', 'pending']);
    expect(state.findings().flatMap(({ result }) => result.violations.map(({ file }) => file))).toEqual(['a']);
    expect(state.consumeFindings()).toEqual([]);
  });

  it('fences a notification that arrives during the final content checks', async () => {
    const { state, options, hashes, track } = fixture();
    track('a');
    track('b');
    let checks = 0;
    options.hash = async (path) => {
      if (path === 'b' && ++checks === 2) track('a', 'A', 'new');
      return hashes.get(path);
    };
    expect(await state.settle()).toEqual([clean(['b'])]);
    expect(state.status().files.map(({ status }) => status)).toEqual(['pending', 'reviewed']);
  });

  it('does not mark omitted files clean or let a hash read failure prevent sibling review', async () => {
    const { state, options, track, hashes, review } = fixture();
    track('good');
    track('unreadable');
    track('omitted');
    options.hash = async (path) => {
      if (path === 'unreadable') throw new Error('read failure');
      return hashes.get(path);
    };
    review.mockResolvedValueOnce(clean(['good']));
    await state.settle();
    expect(review.mock.calls[0][0]).toEqual(['good', 'omitted']);
    expect(state.status().files.map(({ status }) => status)).toEqual(['reviewed', 'failed', 'pending']);
    options.hash = async (path) => hashes.get(path);
    await state.settle();
    expect(review.mock.calls[1][0]).toEqual(['unreadable', 'omitted']);
    expect(state.consumeFindings()).toEqual([]);
  });

  it('cancels work on reload without an old settlement changing the new generation', async () => {
    const { state, options, track } = fixture();
    const started = deferred<AbortSignal>();
    const finish = deferred<void>();
    options.invocation = { runExit: Effect.runPromiseExit };
    options.review = async (files, signal) => {
      started.resolve(signal);
      await finish.promise;
      return { ...clean(files), degraded: true };
    };
    track('a');
    const first = state.settle();
    const oldSignal = await started.promise;
    state.invalidate();
    expect(oldSignal.aborted).toBe(true);
    options.review = async (files) => clean(files);
    const second = state.settle();
    finish.resolve();
    expect(await first).toEqual([]);
    expect(await second).toEqual([clean(['a'])]);
    expect(state.status().files[0].status).toBe('reviewed');
    expect(state.findings()).toEqual([]);
  });

  it('joins an aborted review before reporting its permits released', async () => {
    const { state, track, options } = fixture();
    options.invocation = { runExit: Effect.runPromiseExit };
    const started = deferred<void>();
    const finish = deferred<void>();
    options.review = async (files, signal) => {
      started.resolve();
      await finish.promise;
      signal.throwIfAborted();
      return clean(files);
    };
    track('a');
    track('b', 'B');
    await started.promise;
    state.dispose();
    const joined = state.join();
    expect(options.local.status().active).toBe(1);
    finish.resolve();
    await joined;
    expect(options.local.status().active).toBe(0);
    expect(options.global.status().active).toBe(0);
    expect(state.status().inFlight).toBe(0);
    expect(state.findings()).toEqual([]);
  });

  it('clears session-owned data and does not detach a replacement through an old handle', () => {
    const { options } = fixture();
    const workspace = createReviewState();
    const first = workspace.attach(options);
    first.track({ path: 'a', contentHash: 'hash', boundaryId: 'A', configRoot: '/', configFingerprint: 'config' });
    first.dispose();
    expect(first.checkpoint().files).toEqual([]);
    const replacement = workspace.attach(options);
    replacement.track({
      path: 'b',
      contentHash: 'hash',
      boundaryId: 'B',
      configRoot: '/',
      configFingerprint: 'config',
    });
    first.dispose();
    expect(replacement.status().files).toHaveLength(1);
    workspace.dispose();
    expect(replacement.status().files).toEqual([]);
  });

  it('persists only findings in force, so long sessions keep a bounded checkpoint and restore', async () => {
    const { state, options, track } = fixture();
    for (let index = 0; index < 2101; index += 1) {
      track('a', 'A', String(index));
      const file = state.status().files[0];
      state.acceptExplicit([file], clean(['a']));
    }
    const checkpoint = state.checkpoint();
    expect(checkpoint.delivered).toEqual([]);
    expect(checkpoint.results).toEqual([]);
    const restored = createSessionReviewState(options);
    expect(() => restored.restore(checkpoint)).not.toThrow();
    expect(restored.status().files).toHaveLength(1);
  });

  it('keeps checkpoints bounded across invalidations and drops applied rules', async () => {
    const { state, options, track } = fixture();
    track('a');
    const file = state.status().files[0];
    state.acceptExplicit([file], {
      ...clean(['a']),
      violations: [{ file: 'a', ruleId: 'rule', severity: 'error', message: 'fix this' }],
      appliedRules: [{ ruleId: 'rule' } as never],
    });
    for (let index = 0; index < 500; index += 1) state.invalidate();
    const checkpoint = state.checkpoint();
    expect(checkpoint.files[0].configFingerprint).toHaveLength(64);
    expect(JSON.stringify(checkpoint)).not.toContain('appliedRules');
    const legacy = {
      ...checkpoint,
      files: checkpoint.files.map((item) => ({ ...item, configFingerprint: `config${':invalidated'.repeat(1000)}` })),
    };
    const restored = createSessionReviewState(options);
    expect(() => restored.restore(legacy)).not.toThrow();
    expect(restored.status().files[0].configFingerprint).toHaveLength(64);
  });

  it('skips obsolete queued snapshots before invoking the model', async () => {
    const { state, track, review, options } = fixture();
    options.local.register('one', 1);
    const held = await options.local.acquire(signal());
    track('a');
    track('b', 'B');
    track('a', 'A', 'new');
    const settled = state.settle();
    expect(review).not.toHaveBeenCalled();
    held.release();
    await settled;
    expect(review.mock.calls.map(([files]) => files)).toEqual([['b'], ['a']]);
    expect(state.status().files.find((file) => file.path === 'a')?.reviewedHash).toBe('new');
  });

  it('drops a queued file deleted before its review instead of failing the batch', async () => {
    const { state, track, hashes, review } = fixture();
    track('kept');
    track('gone');
    hashes.delete('gone');
    const results = await state.settle();
    expect(review.mock.calls.map(([files]) => files)).toEqual([['kept']]);
    expect(results.some((result) => result.degraded)).toBe(false);
    expect(state.status().files.map((file) => file.path)).toEqual(['kept']);
  });

  it('cancels a joining caller without aborting the session-owned boundary job', async () => {
    const background = deferred<EvalResult>();
    const { state, track } = fixture(
      vi.fn(async (files: string[]) => (files.includes('a') ? background.promise : clean(files))),
    );
    track('a');
    track('b', 'B');
    const settling = state.settle();
    const controller = new AbortController();
    const joined = state.settle(controller.signal);
    controller.abort(new Error('caller cancelled'));
    await expect(joined).rejects.toThrow('caller cancelled');
    background.resolve(clean(['a']));
    await settling;
    expect(state.status().files.every((file) => file.status === 'reviewed')).toBe(true);
  });

  it('reviews the boundary left behind and flushes only leftovers at settle', async () => {
    const { state, track, review } = fixture();
    track('a1');
    track('a2');
    track('b1', 'B');
    await vi.waitFor(() => expect(review).toHaveBeenCalledWith(['a1', 'a2'], expect.any(AbortSignal)));
    await state.settle();
    expect(review.mock.calls.map(([files]) => files)).toEqual([['a1', 'a2'], ['b1']]);
    await state.settle();
    expect(review).toHaveBeenCalledTimes(2);
    expect(state.status().files.every((file) => file.status === 'reviewed')).toBe(true);
  });

  it('does not acknowledge an old result after a re-edit during review', async () => {
    const pending = deferred<EvalResult>();
    const review = vi.fn(async (files: string[]) => (review.mock.calls.length === 1 ? pending.promise : clean(files)));
    const { state, track } = fixture(review);
    track('a');
    track('b', 'B');
    await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(1));
    track('a', 'A', 'new');
    pending.resolve(clean(['a']));
    await state.settle();
    const current = state.status().files.find((file) => file.path === 'a')!;
    expect(current.contentHash).toBe('new');
    expect(current.reviewedHash).toBe('new');
    expect(review.mock.calls.filter(([files]) => files.includes('a'))).toHaveLength(2);
  });

  it('persists undelivered findings and their hash fence; restores interrupted work as pending', async () => {
    const result = (files: string[]) => ({
      ...clean(files),
      violations: [{ file: files[0], ruleId: 'rule', severity: 'error' as const, message: 'fix this' }],
    });
    const fixtureOne = fixture(vi.fn(async (files: string[]) => result(files)));
    fixtureOne.track('a');
    await fixtureOne.state.settle();
    const checkpoint = fixtureOne.state.checkpoint();
    const restored = createSessionReviewState(fixtureOne.options);
    restored.restore(checkpoint);
    expect(restored.consumeFindings()).toHaveLength(1);
    restored.acknowledge(restored.consumeFindings().map((item) => item.key));
    const replay = createSessionReviewState(fixtureOne.options);
    replay.restore(restored.checkpoint());
    expect(replay.consumeFindings()).toEqual([]);
    replay.track({ path: 'a', configRoot: '/', boundaryId: 'A', contentHash: 'new', configFingerprint: 'config' });
    expect(replay.consumeFindings()).toEqual([]);
    const interrupted = {
      ...checkpoint,
      files: checkpoint.files.map((file) => ({ ...file, status: 'reviewing' as const })),
    };
    restored.restore(interrupted);
    expect(restored.status().files[0].status).toBe('pending');
  });

  it('does not replay a restored failure after an automatic retry with real findings', async () => {
    const failure = { ...clean(['a']), degraded: true, degradedReason: 'Headless capabilities are not installed.' };
    const violation = { file: 'a', ruleId: 'rule', severity: 'error' as const, message: 'fix this' };
    const review = vi
      .fn(async () => ({ ...clean(['a']), violations: [violation] }))
      .mockResolvedValueOnce({
        ...failure,
        violations: [],
      });
    const { state, track, options } = fixture(review);
    track('a');
    await state.settle();
    const checkpoint = state.checkpoint();
    const restored = createSessionReviewState(options);
    restored.restore(checkpoint);
    expect(restored.status().files[0].status).toBe('pending');
    expect(restored.consumeFindings().map(({ result }) => result.degradedReason)).toEqual([failure.degradedReason]);

    const cancelled = AbortSignal.abort(new Error('cancelled'));
    await expect(restored.settle(cancelled)).rejects.toThrow('cancelled');
    expect(review).toHaveBeenCalledTimes(1);
    await restored.settle();
    expect(restored.status().files[0].status).toBe('reviewed');
    expect(restored.consumeFindings().map(({ result }) => result)).toEqual([
      { ...clean(['a']), violations: [violation] },
    ]);

    const reopened = createSessionReviewState(options);
    reopened.restore(restored.checkpoint());
    expect(reopened.findings().map(({ result }) => result.degraded)).toEqual([undefined]);
  });

  it('retains only unresolved files and their acknowledgment when a failed batch is partly retried', async () => {
    const { state, track, options } = fixture(
      vi.fn(async (files: string[]) => ({ ...clean(files), degraded: true, degradedReason: 'offline' })),
    );
    track('a');
    track('b');
    await state.settle();
    const [failure] = state.consumeFindings();
    state.acknowledge([failure.key]);
    const previous = state.checkpoint();

    state.acceptExplicit(
      state.status().files.filter(({ path }) => path === 'a'),
      clean(['a']),
    );
    const updated = state.checkpoint();
    const unresolved = { key: failure.key, delivered: true, result: { ...failure.result, filesReviewed: ['b'] } };
    expect(state.findings()).toEqual([unresolved]);
    expect(state.consumeFindings()).toEqual([]);

    const legacy = createSessionReviewState(options);
    legacy.restore({ ...previous, files: updated.files });
    expect(legacy.findings()).toEqual([unresolved]);
    legacy.acceptExplicit(
      legacy.status().files.filter(({ path }) => path === 'b'),
      clean(['b']),
    );
    expect(legacy.findings()).toEqual([]);
    expect(legacy.checkpoint().results).toEqual([]);
  });
  it('failed output remains unreviewed, deduplicates failures, and releases both permits', async () => {
    const { state, track, options } = fixture(
      vi.fn(async (files: string[]) => ({ ...clean(files), degraded: true, degradedReason: 'invalid JSON' })),
    );
    track('a');
    await state.settle();
    expect(state.status().files[0].status).toBe('failed');
    expect(state.status().files[0].reviewedHash).toBeUndefined();
    const [finding] = state.consumeFindings();
    state.acknowledge([finding.key]);
    await state.settle();
    expect(state.consumeFindings()).toEqual([]);
    expect(options.local.status().active).toBe(0);
    expect(options.global.status().active).toBe(0);
  });
});
