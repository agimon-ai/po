import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { expect, it, vi } from 'vitest';

import { profileSource } from '../../../src/services/operationalSource';

const authority: IntelligenceAuthorityContext = {
  principalIssuer: 'local',
  principalSubject: 'owner',
  identityKind: 'local-owner',
  constituency: 'personal',
  lane: 'private',
  partitionKey: 'private',
  workspaceId: 'w',
  sessionId: 's',
  sessionGeneration: 'g',
  trustedAssistant: true,
  grants: [],
  permittedDestinations: ['session:s'],
  authorityFingerprint: 'fp',
};
const request = { authorityPartition: JSON.stringify(['w', 's']), limit: 100 };
const kpi = {
  id: 'private-kpi',
  action: 'private-action',
  target: 1,
  window: 'daily' as const,
  timezone: 'UTC',
  objectiveRef: { ownerType: 'position' as const, ownerId: 'private-seat', objectiveId: 'private-objective' },
  metricRef: { sourceId: 'private-source', metricId: 'private-metric' },
};
const routine = { id: 'private-routine', objective: 'private-goal', checks: ['private-check'], kpis: [kpi] };
const applied = {
  profileName: 'private-profile',
  generation: 1,
  signal: new AbortController().signal,
  settings: { routines: [routine] },
};
const options = { authority: () => authority, read: () => applied, configured: async () => [routine] };
async function inspect(overrides: Partial<Parameters<typeof profileSource>[0]> = {}) {
  const page = await profileSource({ ...options, ...overrides })(request);
  expect(JSON.stringify(page)).not.toContain('private-');
  return {
    state: page.coverage.state,
    edges: page.records.flatMap((row) => (row.kind === 'edge' ? [row.relation] : [])),
  };
}
it('joins opaque routine and KPI keys without exposing profile data', async () => {
  const page = await profileSource(options)(request);
  expect(page.records).toContainEqual(
    expect.objectContaining({
      kind: 'node',
      entity: expect.objectContaining({ kind: 'kpi', ownerId: sha256(routine.id), id: sha256(kpi.id) }),
    }),
  );
  expect(await inspect()).toEqual({ state: 'ready', edges: ['applied', 'configuredKpi', 'appliedKpi'] });
});
it.each([
  { ...routine, objective: 'private-new' },
  { ...routine, checks: [] },
  { ...routine, kpis: [{ ...kpi, target: 2 }] },
  { ...routine, kpis: [{ ...kpi, metricRef: { ...kpi.metricRef, metricId: 'private-new' } }] },
  { ...routine, kpis: [{ ...kpi, objectiveRef: { ...kpi.objectiveRef, ownerId: 'private-new' } }] },
])('detects executable or link drift %#', async (changed) => {
  expect((await inspect({ configured: async () => [changed] })).edges).toContain('staleAppliedKpi');
});
it('distinguishes added and removed definitions from prose-only profiles', async () => {
  expect((await inspect({ configured: async () => [{ ...routine, id: 'private-other' }] })).edges).toEqual(
    expect.arrayContaining(['missingAppliedKpi', 'removedConfiguredKpi']),
  );
  expect(
    await inspect({
      configured: async () => [],
      read: () => ({ ...applied, settings: { routines: [{ ...routine, kpis: [] }] } }),
    }),
  ).toEqual({ state: 'ready', edges: ['applied', 'profileNotApplicable'] });
  const configured = vi.fn(options.configured);
  expect((await inspect({ configured, read: () => ({ ...applied, profileName: undefined }) })).edges).toEqual([
    'profileNotApplicable',
  ]);
  expect(configured).not.toHaveBeenCalled();
});
it('withholds comparisons on denied, failed, or stale reads', async () => {
  const unavailable = { state: 'partial', edges: ['profileUnavailable'] };
  const configured = vi.fn(options.configured);
  for (const auth of [
    undefined,
    { ...authority, trustedAssistant: false },
    { ...authority, workspaceId: 'other' },
    { ...authority, sessionId: 'other' },
  ])
    expect(await inspect({ authority: () => auth, configured })).toEqual(unavailable);
  expect(configured).not.toHaveBeenCalled();
  expect(await inspect({ read: () => undefined })).toEqual(unavailable);
  expect(await inspect({ configured: async () => undefined })).toEqual(unavailable);
  expect(
    await inspect({
      configured: async () => {
        throw new Error('private-error');
      },
    }),
  ).toEqual(unavailable);
  expect(
    await inspect({
      authority: vi.fn(() => ({ ...authority, authorityFingerprint: 'changed' })).mockReturnValueOnce(authority),
    }),
  ).toEqual(unavailable);
  expect(await inspect({ read: vi.fn(() => ({ ...applied, generation: 2 })).mockReturnValueOnce(applied) })).toEqual(
    unavailable,
  );
  const controller = new AbortController();
  expect(
    await inspect({
      read: () => ({ ...applied, signal: controller.signal }),
      configured: async () => {
        controller.abort();
        return [routine];
      },
    }),
  ).toEqual(unavailable);
});
