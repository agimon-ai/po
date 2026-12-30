import { expect, it, vi } from 'vitest';

import { BoundaryResolver } from '../../src/services/boundaryResolver';
import type { LintExecution } from '../../src/services/lintExecution/type';
import { PreflightChecker } from '../../src/services/preflightChecker';
import { createSessionReview } from '../../src/services/sessionReview/index.edge';
import type { SessionReviewOptions } from '../../src/services/sessionReview/type';
import { testPath } from '../testPath';

const signal = new AbortController().signal;
const identity = {
  abi: 1,
  snapshotId: 'snapshot',
  revision: 'source',
  configHash: 'config',
  rulesHash: 'rules',
} as const;
const request = { files: ['src/a.ts', 'src/b.ts'], mode: 'preflight' as const };
const portable = {
  ...identity,
  tier: 'portable',
  rule: 'lint/coverage@1',
  severity: 'warn',
  includes: ['src/a.ts'],
} as const;
const project = { ...identity, tier: 'project' } as const;
const complete = {
  ...identity,
  mode: request.mode,
  status: 'complete' as const,
  filesReviewed: request.files,
  violations: [],
};

function review(host: LintExecution) {
  return createSessionReview({ signal, lintExecution: () => host } as SessionReviewOptions);
}

it('matches host coverage findings across portable and supervised fixture checks', async () => {
  const checker = new PreflightChecker(testPath, new BoundaryResolver(testPath));
  const [diagnostic] = await checker.check('src/b.ts', {
    configRoot: '/repo',
    rules: new Map(),
    overrides: [],
    boundaries: [],
    ignore: [],
    plugins: [],
  });
  if (diagnostic.severity !== 'warn') throw new Error('Expected host coverage warning.');
  const violations = [{ ...diagnostic, severity: diagnostic.severity, file: 'src/b.ts' } as const];
  const runtime = await review({ snapshot: async () => ({ ...portable, includes: [...portable.includes] }) });
  await expect(runtime.check(request, signal)).resolves.toMatchObject({ violations });
  await expect(runtime.check({ files: request.files }, signal)).rejects.toThrow('unsupported');
  const isolated = await review({
    snapshot: async () => project,
    execute: async (job) => {
      expect(job).toEqual({
        ...project,
        ...request,
        operation: 'lint-plugin',
        timeoutMs: 15000,
        maxOutputBytes: 262144,
      });
      return { ...complete, violations };
    },
  });
  await expect(isolated.check(request, signal)).resolves.toMatchObject({ violations });
});

it('fails closed before dispatch on unsafe paths, unknown plugins and missing execution', async () => {
  const snapshot = vi.fn(async () => project);
  const runtime = await review({ snapshot });
  for (const file of ['/absolute', '../escape', 'bad/../path', 'x'.repeat(513)]) {
    await expect(runtime.check({ files: [file] }, signal)).rejects.toThrow('blocked');
  }
  expect(snapshot).not.toHaveBeenCalled();
  await expect(runtime.check(request, signal)).rejects.toThrow('blocked');
  const unknown = await review({ snapshot: async () => ({ ...portable, includes: [], plugins: ['unknown'] }) });
  await expect(unknown.check(request, signal)).rejects.toThrow('unsupported');
});

it.each([
  { degraded: true },
  { filesReviewed: ['src/a.ts'] },
  { configHash: 'old' },
  { rulesHash: 'old' },
  { revision: 'old' },
  { snapshotId: 'old' },
  { snapshotId: ' snapshot' },
])('rejects stale or incomplete findings %j', async (patch) => {
  const runtime = await review({ snapshot: async () => project, execute: async () => ({ ...complete, ...patch }) });
  await expect(runtime.check(request, signal)).rejects.toThrow('blocked');
});

it('blocks results exceeding the encoded output budget', async () => {
  const finding = { file: 'src/a.ts', severity: 'error' as const, ruleId: 'fixture', message: '界'.repeat(2048) };
  const runtime = await review({
    snapshot: async () => project,
    execute: async () => ({ ...complete, violations: Array.from({ length: 50 }, () => finding) }),
  });
  await expect(runtime.check(request, signal)).rejects.toThrow('oversized');
});

it('interrupts stalled jobs on edits, cancellation and timeout without reusing stale results', async () => {
  vi.useFakeTimers();
  try {
    const snapshot = vi.fn(async () => project);
    const jobs: AbortSignal[] = [];
    const runtime = await review({
      snapshot,
      execute: (_, jobSignal) => {
        jobs.push(jobSignal);
        return new Promise<never>(() => {});
      },
    });
    const first = runtime.check(request, signal);
    await vi.advanceTimersByTimeAsync(0);
    await runtime.observeChanges(request.files);
    await expect(first).rejects.toThrow('changed');
    const caller = new AbortController();
    const second = runtime.check(request, caller.signal);
    await vi.advanceTimersByTimeAsync(0);
    caller.abort(new Error('cancelled'));
    await expect(second).rejects.toThrow('cancelled');
    const third = expect(runtime.check(request, signal)).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(15000);
    await third;
    expect(snapshot).toHaveBeenCalledTimes(3);
    expect(jobs.map((job) => job.aborted)).toEqual([true, true, true]);
  } finally {
    vi.useRealTimers();
  }
});
