import { expect, it } from 'vitest';

import { buildServerAppliedGenerationMap } from '../../src/builders/server/appliedGenerations';

const packageName = 'example';
const first = {
  packageName,
  url: 'file:///a.mjs',
  contentRevision: 'a',
  entry: 'a',
  module: '/a.mjs',
  scopes: [],
  owners: [],
  required: false,
};
const next = { ...first, url: 'file:///b.mjs', contentRevision: 'b' };
const serving = { packageName, generation: 1, effectiveBuildIdentity: 'a', effectiveSnapshotRoot: null };
const disabled = { packageName, generation: null, effectiveBuildIdentity: null, effectiveSnapshotRoot: null };
const previous = buildServerAppliedGenerationMap(new Map(), [first], [{ ...serving, status: 'installed' }]);
const pendingDesired = { candidate: next, missingContracts: ['database'] };

it('projects only explicitly committed generations and respects target boundaries', () => {
  expect(previous.get(packageName)?.entry).toBe(first);
  expect(buildServerAppliedGenerationMap(previous, [next], []).size).toBe(0);
  expect(buildServerAppliedGenerationMap(previous, [next], [], new Set(['other'])).get(packageName)?.entry).toBe(first);
  for (const status of ['installed', 'borrowed'] as const) {
    const outcome = { ...serving, generation: 2, effectiveBuildIdentity: 'b', status };
    expect(buildServerAppliedGenerationMap(previous, [next], [outcome]).get(packageName)?.entry).toBe(next);
  }
  const ancestor = { ...serving, status: 'borrowed' as const, effectiveSnapshotRoot: '/pinned' };
  expect(buildServerAppliedGenerationMap(previous, [next], [ancestor]).get(packageName)).toEqual(ancestor);
});

it('keeps active bytes distinct from pending or failed replacements', () => {
  for (const outcome of [
    { ...serving, status: 'active_with_pending_replacement', pendingDesired },
    { ...serving, status: 'failed_kept_previous', previous: 'retained', reason: 'failed' },
    { ...serving, status: 'failed_kept_previous', previous: 'restored', reason: 'failed' },
  ] as const)
    expect(buildServerAppliedGenerationMap(previous, [next], [outcome]).get(packageName)).toEqual({
      ...outcome,
      entry: first,
    });
});

it('preserves recipes and withdrawal evidence without publishing a disabled entry', () => {
  for (const outcome of [
    { ...disabled, status: 'pending_initial', pendingDesired },
    { ...disabled, status: 'deferred', retainedCandidate: next },
    { ...disabled, status: 'failed_initial', previous: 'none', reason: 'failed' },
    { ...disabled, status: 'failed_lost', previous: 'lost', reason: 'failed' },
    { ...disabled, status: 'withdrawn' },
    { ...disabled, status: 'removed' },
  ] as const)
    expect(buildServerAppliedGenerationMap(previous, [next], [outcome]).get(packageName)).toEqual(outcome);
});

it('uses the bootstrap survivor on the first reload but never resurrects a withdrawal', () => {
  const failed = { ...serving, status: 'failed_kept_previous', previous: 'retained', reason: 'failed' } as const;
  const boot = buildServerAppliedGenerationMap(new Map(), [next], [failed], undefined, [first]);
  expect(boot.get(packageName)?.entry).toBe(first);
  const withdrawn = buildServerAppliedGenerationMap(boot, [next], [{ ...disabled, status: 'withdrawn' }]);
  expect(
    buildServerAppliedGenerationMap(withdrawn, [next], [failed], undefined, [first]).get(packageName)?.entry,
  ).toBeUndefined();
});

it('normalizes exact ABI v1 URL outcomes without accepting stale or mismatched ancestor identities', () => {
  const hash = 'a'.repeat(64);
  const root = '/example/node_modules/.po-snapshots/' + hash;
  const entry = { ...next, contentRevision: null, url: 'file://' + root + '/index.mjs' };
  const outcome = { ...serving, status: 'borrowed', effectiveBuildIdentity: entry.url } as const;
  const applied = buildServerAppliedGenerationMap(new Map(), [entry], [outcome]);
  expect(applied.get(packageName)).toEqual({
    ...outcome,
    entry,
    effectiveSnapshotRoot: root,
    effectiveBuildIdentity: hash,
  });
  const stale = { ...outcome, status: 'installed', effectiveBuildIdentity: 'stale' } as const;
  const rejected = buildServerAppliedGenerationMap(applied, [entry], [stale]);
  expect(rejected.get(packageName)?.entry).toBeUndefined();
});

it('retains explicitly reported installed siblings and autonomous survivors by exact identity', () => {
  const installed = { ...serving, status: 'installed' } as const;
  const targeted = buildServerAppliedGenerationMap(previous, [next], [installed], new Set(['other']));
  expect(targeted.get(packageName)?.entry).toBe(first);
  const autonomous = buildServerAppliedGenerationMap(previous, [], [installed]);
  expect(autonomous.get(packageName)?.entry).toBe(first);
});

it('accounts mixed survivors on abort without crediting stale or pending candidates', () => {
  const sibling = { ...next, packageName: 'sibling' };
  const stale = { ...next, packageName: 'stale' };
  const pending = { ...next, packageName: 'pending' };
  const aborted = buildServerAppliedGenerationMap(
    previous,
    [next, sibling, stale, pending],
    [
      { ...serving, status: 'failed_kept_previous', previous: 'restored', reason: 'abort' },
      { ...serving, packageName: 'sibling', status: 'installed', effectiveBuildIdentity: 'b' },
      { ...serving, packageName: 'stale', status: 'installed' },
      { ...disabled, packageName: 'pending', status: 'pending_initial', pendingDesired },
    ],
  );
  expect([...aborted.values()].map((item) => item.entry)).toEqual([first, sibling, undefined, undefined]);
});

it('never replaces a serving recipe with a failed graph at the same content identity', () => {
  const failed = { ...first, graphError: 'missing export' };
  const outcome = { ...serving, status: 'installed' as const };
  expect(buildServerAppliedGenerationMap(previous, [failed], [outcome]).get(packageName)?.entry).toBe(first);
  expect(buildServerAppliedGenerationMap(new Map(), [failed], [outcome]).get(packageName)?.entry).toBeUndefined();
});
