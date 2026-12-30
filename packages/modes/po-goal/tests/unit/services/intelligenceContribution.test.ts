import {
  type IntelligenceAuthorityContext,
  validateIntelligenceContribution,
  validateIntelligenceDeltaBatch,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it } from 'vitest';

import { projectGoalInspection } from '../../../src/services/goalInspection';
import {
  createGoalIntelligenceContributor,
  PO_GOAL_CONTRIBUTOR_ID,
} from '../../../src/services/intelligenceContribution';
import type { ActiveGoal } from '../../../src/types/goal';

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'issuer-1',
    principalSubject: 'user-1',
    identityKind: 'hosted',
    partitionKey: 'part-1',
    constituency: 'personal',
    lane: 'private',
    permittedDestinations: ['session:s1'],
    sessionGeneration: 'gen-1',
    authorityFingerprint: 'fp-1',
    workspaceId: 'ws-1',
    sessionId: 's1',
    trustedAssistant: false,
    grants: [],
    ...overrides,
  };
}

function makeGoal(overrides: Partial<ActiveGoal> = {}): ActiveGoal {
  return {
    id: 'goal-1',
    text: 'Finish Wave 2 read-only inspection',
    status: 'active',
    startedAt: 1_000,
    updatedAt: 2_000,
    iteration: 2,
    tokensUsed: 12_000,
    timeUsedSeconds: 90,
    baselineTokens: 2_000,
    automaticModelTurns: 1,
    toolFreeRepeatCount: 0,
    criteria: [{ id: 'c1', text: 'Unit tests pass' }],
    ...overrides,
  };
}

describe('createGoalIntelligenceContributor', () => {
  it('declares po-goal metadata and read-only goalInspection.inspect metadata', () => {
    const contributor = createGoalIntelligenceContributor({
      inspect: () => ({ present: false, goal: null }),
      isActive: () => true,
    });
    expect(contributor.id).toBe(PO_GOAL_CONTRIBUTOR_ID);
    expect(contributor.families).toEqual(['signal', 'suppression', 'inspection']);
    expect(contributor.inspections).toHaveLength(1);
    expect(contributor.inspections![0]!.namespace).toBe('goalInspection');
    expect(contributor.inspections![0]!.operation).toBe('inspect');
  });

  it('emits signal and already-in-progress suppression when goal idle continuation is active', async () => {
    const contributor = createGoalIntelligenceContributor({
      inspect: () => projectGoalInspection({ goal: makeGoal({ idleConsumed: true }) }),
      isActive: () => true,
    });
    const batch = await contributor.collect({
      authority: makeAuthority(),
      now: '2026-12-21T01:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(validateIntelligenceDeltaBatch(batch)).toEqual({ ok: true, value: batch });
    expect(batch.items).toHaveLength(2);
    const signal = batch.items.find((item) => item.kind === 'signal');
    const suppression = batch.items.find((item) => item.kind === 'suppression');
    expect(signal).toBeDefined();
    expect(suppression).toBeDefined();
    if (signal?.kind === 'signal') {
      expect(signal.state).toBe('active-continuation');
      expect(signal.references[0]?.namespace).toBe('po-goal');
      expect(signal.references[0]?.resourceType).toBe('goal');
      expect(signal.correlationKeys?.[0]).toEqual({
        namespace: 'po-goal',
        kind: 'goal-id',
        value: 'goal-1',
      });
      expect(validateIntelligenceContribution(signal)).toEqual({ ok: true, value: signal });
    }
    if (suppression?.kind === 'suppression') {
      expect(suppression.reason).toBe('already-in-progress');
    }
  });

  it('emits waiting-on-dependency suppression for blocked goals', async () => {
    const contributor = createGoalIntelligenceContributor({
      inspect: () =>
        projectGoalInspection({
          goal: makeGoal({
            status: 'blocked',
            blocker: { reason: 'Waiting for review', evidence: 'ev' },
          }),
        }),
      isActive: () => true,
    });
    const batch = await contributor.collect({
      authority: makeAuthority({ lane: 'organizational', constituency: 'org-seat' }),
      now: '2026-12-21T01:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(validateIntelligenceDeltaBatch(batch)).toEqual({ ok: true, value: batch });
    const suppression = batch.items.find((item) => item.kind === 'suppression');
    expect(suppression?.kind).toBe('suppression');
    if (suppression?.kind === 'suppression') {
      expect(suppression.reason).toBe('waiting-on-dependency');
      expect(suppression.audience.scope).toBe('org-seat');
    }
  });

  it('emits signal without suppression for idle active goal and skips unchanged cursor', async () => {
    const contributor = createGoalIntelligenceContributor({
      inspect: () => projectGoalInspection({ goal: makeGoal() }),
      isActive: () => true,
    });
    const first = await contributor.collect({
      authority: makeAuthority(),
      now: '2026-12-21T01:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(first.items).toHaveLength(1);
    expect(first.items[0]?.kind).toBe('signal');

    const second = await contributor.collect({
      authority: makeAuthority(),
      cursor: first.nextCursor,
      now: '2026-12-21T01:01:00.000Z',
      signal: new AbortController().signal,
    });
    expect(second.items).toEqual([]);
    expect(first.isDelta).toBe(false);
    expect(second).toMatchObject({ nextCursor: first.nextCursor, isDelta: true, removedIds: [] });
  });

  it('returns empty batch when inactive, aborted, or no active goal is present', async () => {
    const inactive = createGoalIntelligenceContributor({
      inspect: () => projectGoalInspection({ goal: makeGoal() }),
      isActive: () => false,
    });
    expect(
      (
        await inactive.collect({
          authority: makeAuthority(),
          now: '2026-12-21T01:00:00.000Z',
          signal: new AbortController().signal,
        })
      ).items,
    ).toEqual([]);

    const controller = new AbortController();
    controller.abort();
    const active = createGoalIntelligenceContributor({
      inspect: () => projectGoalInspection({ goal: makeGoal() }),
      isActive: () => true,
    });
    expect(
      (
        await active.collect({
          authority: makeAuthority(),
          now: '2026-12-21T01:00:00.000Z',
          signal: controller.signal,
        })
      ).items,
    ).toEqual([]);

    const empty = createGoalIntelligenceContributor({
      inspect: () => ({ present: false, goal: null }),
      isActive: () => true,
    });
    expect(
      (
        await empty.collect({
          authority: makeAuthority(),
          now: '2026-12-21T01:00:00.000Z',
          signal: new AbortController().signal,
        })
      ).items,
    ).toEqual([]);
  });

  it('emits full replacement snapshot on changed goal and empty full snapshot when goal is removed', async () => {
    let currentGoal: ActiveGoal | undefined = makeGoal({ idleConsumed: true, updatedAt: 2_000 });
    const contributor = createGoalIntelligenceContributor({
      inspect: () => projectGoalInspection({ goal: currentGoal }),
      isActive: () => true,
    });

    const first = await contributor.collect({
      authority: makeAuthority(),
      now: '2026-12-21T01:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(first.isDelta).toBe(false);
    expect(first.items).toHaveLength(2);
    expect(first.items.some((item) => item.kind === 'suppression' && item.reason === 'already-in-progress')).toBe(true);

    currentGoal = makeGoal({
      status: 'blocked',
      idleConsumed: false,
      updatedAt: 3_000,
      blocker: { reason: 'Waiting for review', evidence: 'ev' },
    });
    const changed = await contributor.collect({
      authority: makeAuthority(),
      cursor: first.nextCursor,
      now: '2026-12-21T01:01:00.000Z',
      signal: new AbortController().signal,
    });
    expect(validateIntelligenceDeltaBatch(changed)).toEqual({ ok: true, value: changed });
    expect(changed.isDelta).toBe(false);
    expect(changed.nextCursor).not.toBe(first.nextCursor);
    expect(changed.items.some((item) => item.kind === 'suppression' && item.reason === 'waiting-on-dependency')).toBe(
      true,
    );
    expect(changed.items.some((item) => item.kind === 'suppression' && item.reason === 'already-in-progress')).toBe(
      false,
    );

    currentGoal = undefined;
    const removed = await contributor.collect({
      authority: makeAuthority(),
      cursor: changed.nextCursor,
      now: '2026-12-21T01:02:00.000Z',
      signal: new AbortController().signal,
    });
    expect(validateIntelligenceDeltaBatch(removed)).toEqual({ ok: true, value: removed });
    expect(removed).toEqual({ items: [], nextCursor: 'none', isDelta: false });
  });
});
