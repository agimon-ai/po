import { type IntelligenceAuthorityContext, validateIntelligenceDeltaBatch } from '@agimon-ai/po-core/intelligence';
import type { ProfileRuntimeSnapshot } from '@agimon-ai/po-profile';
import { type Task, type TaskBinding, taskProgress } from '@agimon-ai/po-task/taskService';
import { describe, expect, it, vi } from 'vitest';

import {
  createRoutineIntelligenceContributor,
  createRoutineSessionTenancyVerifier,
  PO_ROUTINE_CONTRIBUTOR_ID,
  ROUTINE_MAX_PAYLOAD_BYTES,
  ROUTINE_MAX_RENDERED_CHARS,
  ROUTINE_MAX_SIGNALS,
} from '../../src/services/intelligenceContribution';
import { planRoutines } from '../../src/services/routine';
import type { RoutineInspection } from '../../src/services/routine/type';
import { computeRoutineTrajectory } from '../../src/services/routineTrajectory';

function makeBinding(overrides: Partial<TaskBinding> = {}): TaskBinding {
  return {
    key: 'binding-key-1',
    definition: 'def-hash-1',
    subject: 'Daily outreach',
    description: 'Send verified outreach updates',
    target: 4,
    timezone: 'Australia/Sydney',
    ...overrides,
  };
}

function makeTask(binding: TaskBinding, anchor: string, overrides: Partial<Task> = {}): Task {
  return {
    id: 101,
    binding,
    subject: binding.subject,
    status: 'pending',
    timebox: {
      anchor,
      zone: binding.timezone,
      window: '1d',
      target: binding.target,
    },
    ...overrides,
  };
}

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'https://issuer.example',
    principalSubject: 'user-1',
    identityKind: 'hosted',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'partition-personal-1',
    sessionId: 'session-1',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['session-1'],
    authorityFingerprint: 'fp-1',
    ...overrides,
  };
}

function makeInspection(bindings: TaskBinding[], tasks: Task[], applied = true): RoutineInspection {
  return {
    applied,
    routines: [],
    bindings,
    tasks,
    progress: [],
  };
}

describe('computeRoutineTrajectory', () => {
  it('returns unapplied empty trajectory when profile is not applied or timestamp is invalid', () => {
    const binding = makeBinding();
    const unapplied = computeRoutineTrajectory(makeInspection([binding], [], false), Date.now(), taskProgress);
    expect(unapplied.applied).toBe(false);
    expect(unapplied.items).toEqual([]);

    const badNow = computeRoutineTrajectory(makeInspection([binding], [], true), Number.NaN, taskProgress);
    expect(badNow.applied).toBe(false);
    expect(badNow.items).toEqual([]);
  });

  it('computes satisfied trajectory with remaining=0 and exact DST-aware Australia/Sydney window', () => {
    // 2026-04-05 is DST fall-back day in Australia/Sydney (AEDT -> AEST, 25-hour local day)
    const now = Date.parse('2026-04-05T03:00:00Z');
    const anchor = '2026-04-04T15:00:00Z';
    const binding = makeBinding({ target: 4, timezone: 'Australia/Sydney' });
    const task = makeTask(binding, anchor, {
      runs: { total: 4, count: 4, lastDoneAt: anchor, window: 1 },
    });

    const result = computeRoutineTrajectory(makeInspection([binding], [task]), now, taskProgress);
    expect(result.applied).toBe(true);
    expect(result.items).toHaveLength(1);
    const [item] = result.items;
    expect(item.state).toBe('satisfied');
    expect(item.verifiedCount).toBe(4);
    expect(item.remaining).toBe(0);
    expect(item.pendingVerification).toBe(false);
    expect(item.windowStart).toBeDefined();
    expect(item.windowEnd).toBeDefined();
    expect(item.windowId).toContain('Australia/Sydney:');
    expect(Date.parse(item.windowEnd!) - Date.parse(item.windowStart!)).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);
  });

  it('handles DST spring-forward day in America/New_York without throwing', () => {
    const now = Date.parse('2026-03-08T15:00:00Z');
    const anchor = '2026-03-08T06:00:00Z';
    const binding = makeBinding({ target: 2, timezone: 'America/New_York' });
    const task = makeTask(binding, anchor, {
      runs: { total: 1, count: 1, lastDoneAt: anchor, window: 1 },
    });

    const result = computeRoutineTrajectory(makeInspection([binding], [task]), now, taskProgress);
    expect(result.items[0].state).toBe('in-progress');
    expect(result.items[0].verifiedCount).toBe(1);
    expect(result.items[0].remaining).toBe(1);
    expect(result.items[0].timezone).toBe('America/New_York');
  });

  it('never treats pending verification or completed status without verified runs as satisfied', () => {
    const now = Date.parse('2026-04-06T12:00:00Z');
    const anchor = '2026-04-06T00:00:00Z';
    const binding = makeBinding({ target: 3, timezone: 'UTC' });
    const task = makeTask(binding, anchor, {
      status: 'completed',
      runs: { total: 1, count: 1, lastDoneAt: anchor, window: 1 },
    });

    const result = computeRoutineTrajectory(makeInspection([binding], [task]), now, taskProgress);
    const [item] = result.items;
    expect(item.state).not.toBe('satisfied');
    expect(item.verifiedCount).toBe(1);
    expect(item.remaining).toBe(2);
    expect(item.pendingVerification).toBe(true);
  });

  it('marks blocked when task failed or has an open blocker, and clears when blocker completes', () => {
    const now = Date.parse('2026-04-06T06:00:00Z');
    const anchor = '2026-04-06T00:00:00Z';
    const binding = makeBinding({ target: 2, timezone: 'UTC' });
    const openBlocker: Task = { id: 50, subject: 'Fix auth', status: 'in_progress' };
    const blockedTask = makeTask(binding, anchor, { blockedBy: [50] });

    const blockedResult = computeRoutineTrajectory(
      makeInspection([binding], [blockedTask, openBlocker]),
      now,
      taskProgress,
    );
    expect(blockedResult.items[0].state).toBe('blocked');

    const resolvedBlocker: Task = { id: 50, subject: 'Fix auth', status: 'completed' };
    const unblockedResult = computeRoutineTrajectory(
      makeInspection([binding], [blockedTask, resolvedBlocker]),
      now,
      taskProgress,
    );
    expect(unblockedResult.items[0].state).toBe('in-progress');

    const failedTask = makeTask(binding, anchor, { status: 'failed' });
    const failedResult = computeRoutineTrajectory(makeInspection([binding], [failedTask]), now, taskProgress);
    expect(failedResult.items[0].state).toBe('blocked');
  });

  it('treats linear elapsed-day pace as a weak prioritization feature (at-risk), never hard failure', () => {
    const anchor = '2026-04-06T00:00:00Z';
    const now = Date.parse('2026-04-06T18:00:00Z'); // 75% through UTC day
    const binding = makeBinding({ target: 4, timezone: 'UTC' });
    const task = makeTask(binding, anchor, {
      status: 'pending',
      runs: { total: 1, count: 1, lastDoneAt: anchor, window: 1 },
    });

    const result = computeRoutineTrajectory(makeInspection([binding], [task]), now, taskProgress);
    const [item] = result.items;
    expect(item.state).toBe('at-risk');
    expect(item.paceHint).toBe('behind');
    expect(item.elapsedRatio).toBeCloseTo(0.75, 2);
    expect(item.remaining).toBe(3);

    // If work is actively running, it stays in-progress rather than at-risk.
    const activeTask = makeTask(binding, anchor, {
      status: 'in_progress',
      runs: { total: 1, count: 1, lastDoneAt: anchor, window: 1 },
    });
    const activeResult = computeRoutineTrajectory(makeInspection([binding], [activeTask]), now, taskProgress);
    expect(activeResult.items[0].state).toBe('in-progress');
    expect(activeResult.items[0].hasActiveWork).toBe(true);
  });

  it('returns unknown for invalid targets, invalid timezones, missing tasks, and definition hash mismatches', () => {
    const now = Date.parse('2026-04-06T06:00:00Z');
    const anchor = '2026-04-06T00:00:00Z';

    const targetZero = makeBinding({ key: 'k-0', target: 0 });
    const target25 = makeBinding({ key: 'k-25', target: 25 });
    const badZone = makeBinding({ key: 'k-tz', timezone: 'Mars/Olympus' });
    const mismatched = makeBinding({ key: 'k-mm', definition: 'def-v2', subject: 'Same title' });
    // Task shares the exact same subject/title and key, but has an older definition hash -> must NOT match!
    const oldTask = makeTask(makeBinding({ key: 'k-mm', definition: 'def-v1', subject: 'Same title' }), anchor);

    const result = computeRoutineTrajectory(
      makeInspection([targetZero, target25, badZone, mismatched], [oldTask]),
      now,
      taskProgress,
    );
    expect(result.items.map((item) => item.state)).toEqual(['unknown', 'unknown', 'unknown', 'unknown']);
  });
});

function makeSnapshot(overrides: Partial<ProfileRuntimeSnapshot> = {}): ProfileRuntimeSnapshot {
  return {
    profileName: 'assistant',
    generation: 1,
    signal: new AbortController().signal,
    settings: { routines: [] },
    ...overrides,
  };
}

describe('createRoutineIntelligenceContributor', () => {
  it('emits valid schema-checked signals, suppressions, opportunities, and guidance without cross-domain refs', async () => {
    const anchor = '2026-04-06T00:00:00Z';
    const now = '2026-04-06T18:00:00.000Z';

    const satisfiedBinding = makeBinding({ key: 'b-sat', subject: 'Morning report', target: 2, timezone: 'UTC' });
    const activeBinding = makeBinding({ key: 'b-act', subject: 'Code review', target: 3, timezone: 'UTC' });
    const atRiskBinding = makeBinding({ key: 'b-risk', subject: 'Customer reply', target: 4, timezone: 'UTC' });
    const blockedBinding = makeBinding({ key: 'b-blk', subject: 'Deploy check', target: 2, timezone: 'UTC' });

    const inspection = makeInspection(
      [satisfiedBinding, activeBinding, atRiskBinding, blockedBinding],
      [
        makeTask(satisfiedBinding, anchor, {
          id: 1,
          runs: { total: 2, count: 2, lastDoneAt: anchor, window: 1 },
        }),
        makeTask(activeBinding, anchor, {
          id: 2,
          status: 'pending',
          delegation: { requestId: 'req-1', agent: 'helper', state: 'running' },
          runs: { total: 1, count: 1, lastDoneAt: anchor, window: 1 },
        }),
        makeTask(atRiskBinding, anchor, {
          id: 3,
          status: 'pending',
          runs: { total: 1, count: 1, lastDoneAt: anchor, window: 1 },
        }),
        makeTask(blockedBinding, anchor, {
          id: 4,
          status: 'failed',
        }),
      ],
    );

    const snapshot = makeSnapshot();
    const inspect = vi.fn(async () => inspection);
    const contributor = createRoutineIntelligenceContributor({
      readApplied: () => snapshot,
      verifySourceTenancy: () => ({
        scope: 'personal',
        profileName: 'assistant',
        generation: 1,
        principalIssuer: 'https://issuer.example',
        principalSubject: 'user-1',
      }),
      inspect,
      taskProgress,
      isActive: () => true,
    });

    expect(contributor.id).toBe(PO_ROUTINE_CONTRIBUTOR_ID);
    const batch = await contributor.collect({
      authority: makeAuthority(),
      now,
      signal: new AbortController().signal,
    });

    const validation = validateIntelligenceDeltaBatch(batch);
    expect(validation.ok).toBe(true);
    expect(inspect).toHaveBeenCalledOnce();

    // Satisfied emits authoritative already-completed suppression until rollover
    const satSuppression = batch.items.find((item) => item.kind === 'suppression' && item.id.includes('b-sat'));
    expect(satSuppression).toMatchObject({
      kind: 'suppression',
      reason: 'already-completed',
      until: '2026-04-07T00:00:00.000Z',
    });

    // Active delegation emits already-in-progress suppression with bounded TTL (<= 30m)
    const activeSuppression = batch.items.find((item) => item.kind === 'suppression' && item.id.includes('b-act'));
    expect(activeSuppression).toMatchObject({
      kind: 'suppression',
      reason: 'already-in-progress',
      until: '2026-04-06T18:30:00.000Z',
    });

    // At-risk emits an opportunity citing the emitted signal ID
    const riskSignal = batch.items.find((item) => item.kind === 'signal' && item.id.includes('b-risk'));
    const riskOpportunity = batch.items.find((item) => item.kind === 'opportunity' && item.id.includes('b-risk'));
    expect(riskOpportunity).toMatchObject({
      kind: 'opportunity',
      intent: 'act',
      evidenceRefs: [riskSignal!.id],
    });

    // Blocked emits advisory guidance only, no opportunity or suppression
    const blockedGuidance = batch.items.find((item) => item.kind === 'guidance' && item.id.includes('b-blk'));
    expect(blockedGuidance).toMatchObject({ kind: 'guidance', guidanceType: 'routine-blocked' });
    expect(batch.items.find((item) => item.kind === 'opportunity' && item.id.includes('b-blk'))).toBeUndefined();
    expect(batch.items.find((item) => item.kind === 'suppression' && item.id.includes('b-blk'))).toBeUndefined();

    // Strict objective identity: every reference stays inside po-routine / routine-binding
    for (const item of batch.items) {
      for (const ref of item.references) {
        expect(ref.namespace).toBe('po-routine');
        expect(ref.resourceType).toBe('routine-binding');
      }
    }
  });

  it('denies private routine in organizational lane and rejects mismatched source tenancy before calling inspect', async () => {
    const anchor = '2026-04-06T00:00:00Z';
    const now = '2026-04-06T06:00:00.000Z';
    const binding = makeBinding({ key: 'b-1', target: 2, timezone: 'UTC' });
    const inspection = makeInspection([binding], [makeTask(binding, anchor)]);
    const inspect = vi.fn(async () => inspection);
    const snapshot = makeSnapshot({ profileName: 'personal-assistant', generation: 1 });

    // Personal verified source must NEVER be relabeled into an organizational lane
    const personalContributor = createRoutineIntelligenceContributor({
      readApplied: () => snapshot,
      verifySourceTenancy: () => ({
        scope: 'personal',
        profileName: 'personal-assistant',
        generation: 1,
        principalIssuer: 'https://issuer.example',
        principalSubject: 'user-1',
      }),
      inspect,
      taskProgress,
      isActive: () => true,
    });

    const orgAttempt = await personalContributor.collect({
      authority: makeAuthority({
        constituency: 'org-seat',
        lane: 'organizational',
        seatId: 'seat-eng-1',
        workspaceId: 'ws-1',
        partitionKey: 'org-part-1',
      }),
      now,
      signal: new AbortController().signal,
    });
    expect(orgAttempt.items).toEqual([]);
    expect(inspect).not.toHaveBeenCalled();

    // Mismatched principal subject must fail closed before inspect
    const subjectMismatch = await personalContributor.collect({
      authority: makeAuthority({ principalSubject: 'user-other' }),
      now,
      signal: new AbortController().signal,
    });
    expect(subjectMismatch.items).toEqual([]);
    expect(inspect).not.toHaveBeenCalled();

    // Verified personal-in-space audience stays private
    const nested = await personalContributor.collect({
      authority: makeAuthority({
        lane: 'private',
        parentSpaceId: 'space-parent-1',
        partitionKey: 'nested-part-1',
      }),
      now,
      signal: new AbortController().signal,
    });
    expect(nested.items[0].audience).toEqual({
      scope: 'personal-in-space',
      partitionKey: 'nested-part-1',
    });
    expect(inspect).toHaveBeenCalledOnce();
  });

  it('uses verified pinOrg routine projection (not mutable settings) and rejects stale generations', async () => {
    const anchor = '2026-04-06T00:00:00Z';
    const now = '2026-04-06T06:00:00.000Z';
    const pinnedRoutines = [
      {
        id: 'org-r-1',
        objective: 'Verified org objective',
        checks: ['receipt'],
        kpis: [{ id: 'k-1', action: 'Pinned check', window: 'daily' as const, target: 2, timezone: 'UTC' }],
      },
    ];
    const mutableRoutines = [
      {
        id: 'mutable-r-2',
        objective: 'Unverified mutable objective',
        checks: ['receipt'],
        kpis: [{ id: 'k-2', action: 'Mutable check', window: 'daily' as const, target: 2, timezone: 'UTC' }],
      },
    ];

    let currentSnapshot = makeSnapshot({
      profileName: 'org:acme',
      generation: 3,
      settings: { routines: mutableRoutines },
    });
    const pinnedSnapshot = makeSnapshot({
      profileName: 'org:acme',
      generation: 3,
      settings: { routines: pinnedRoutines },
    });
    const pinnedBinding = planRoutines(pinnedSnapshot)[0].binding;
    const mutableBinding = planRoutines(currentSnapshot)[0].binding;

    const inspect = vi.fn(async () =>
      makeInspection(
        [mutableBinding],
        [makeTask(pinnedBinding, anchor, { id: 10 }), makeTask(mutableBinding, anchor, { id: 11 })],
      ),
    );

    const contributor = createRoutineIntelligenceContributor({
      readApplied: () => currentSnapshot,
      verifySourceTenancy: createRoutineSessionTenancyVerifier({
        readApplied: () => currentSnapshot,
        readTenancy: () => ({
          pinOrg: async () => ({
            ref: { scope: 'org' as const, id: 'acme' },
            version: 7,
            personaPrompt: 'Org assistant',
            routines: pinnedRoutines,
          }),
          readMember: async () => {
            throw new Error('should not call readMember for org lane');
          },
        }),
        readStarter: () => ({ issuer: 'https://issuer.example', subject: 'user-1', org: 'acme' }),
        readWorkspaceId: () => 'ws-1',
        readSessionId: () => 'session-1',
        isActive: () => true,
      }),
      inspect,
      taskProgress,
      isActive: () => true,
    });

    const orgAuthority = makeAuthority({
      constituency: 'org-seat',
      lane: 'organizational',
      seatId: 'seat-1',
      workspaceId: 'ws-1',
      sessionId: 'session-1',
      partitionKey: 'org-part-1',
    });

    const batch = await contributor.collect({
      authority: orgAuthority,
      now,
      signal: new AbortController().signal,
    });
    expect(batch.items.length).toBeGreaterThan(0);
    expect(batch.items[0].audience).toEqual({
      scope: 'org-seat',
      partitionKey: 'org-part-1',
      workspaceId: 'ws-1',
      seatId: 'seat-1',
    });
    const serialized = JSON.stringify(batch);
    expect(serialized).toContain('Pinned check');
    expect(serialized).not.toContain('Mutable check');

    // Generation bump while inspect is in flight discards late result
    const inspectStale = vi.fn(async () => {
      currentSnapshot = makeSnapshot({
        profileName: 'org:acme',
        generation: 4,
        settings: { routines: mutableRoutines },
      });
      return makeInspection([pinnedBinding], [makeTask(pinnedBinding, anchor, { id: 10 })]);
    });
    const staleContributor = createRoutineIntelligenceContributor({
      readApplied: () => currentSnapshot,
      verifySourceTenancy: () => ({
        scope: 'org-seat',
        profileName: 'org:acme',
        generation: 3,
        orgProfileId: 'acme',
        version: 7,
        workspaceId: 'ws-1',
        sessionId: 'session-1',
        seatId: 'seat-1',
        routines: pinnedRoutines,
      }),
      inspect: inspectStale,
      taskProgress,
      isActive: () => true,
    });
    currentSnapshot = makeSnapshot({ profileName: 'org:acme', generation: 3, settings: { routines: pinnedRoutines } });
    const staleBatch = await staleContributor.collect({
      authority: orgAuthority,
      now,
      signal: new AbortController().signal,
    });
    expect(staleBatch.items).toEqual([]);
  });

  it('caps emitted batch strictly to 8 signals, 8 KiB structured payload, and 1,200 rendered chars', async () => {
    const anchor = '2026-04-06T00:00:00Z';
    const now = '2026-04-06T20:00:00.000Z';
    const bindings: TaskBinding[] = [];
    const tasks: Task[] = [];
    for (let i = 0; i < 20; i++) {
      const binding = makeBinding({
        key: `b-cap-${i}`,
        subject: `Very verbose routine KPI subject number ${i} ${'x'.repeat(120)}`,
        target: 4,
        timezone: 'UTC',
      });
      bindings.push(binding);
      tasks.push(
        makeTask(binding, anchor, {
          id: 200 + i,
          status: i % 3 === 0 ? 'failed' : 'pending',
          runs: { total: i % 2, count: i % 2, lastDoneAt: anchor, window: 1 },
        }),
      );
    }

    const snapshot = makeSnapshot();
    const contributor = createRoutineIntelligenceContributor({
      readApplied: () => snapshot,
      verifySourceTenancy: () => ({
        scope: 'personal',
        profileName: 'assistant',
        generation: 1,
      }),
      inspect: async () => makeInspection(bindings, tasks),
      taskProgress,
      isActive: () => true,
    });

    const batch = await contributor.collect({
      authority: makeAuthority(),
      now,
      signal: new AbortController().signal,
    });

    expect(validateIntelligenceDeltaBatch(batch).ok).toBe(true);
    const signalIds = new Set(batch.items.filter((item) => item.kind === 'signal').map((item) => item.id));
    expect(signalIds.size).toBeLessThanOrEqual(ROUTINE_MAX_SIGNALS);

    const payloadBytes = new TextEncoder().encode(JSON.stringify(batch)).byteLength;
    expect(payloadBytes).toBeLessThanOrEqual(ROUTINE_MAX_PAYLOAD_BYTES);

    let renderedChars = 0;
    for (const item of batch.items) {
      if (item.kind === 'signal') {
        renderedChars += item.signalType.length + item.state.length + item.summary.length + 12;
      } else if (item.kind === 'suppression') {
        renderedChars += item.reason.length + item.until.length + 12;
      } else if (item.kind === 'opportunity') {
        renderedChars += item.summary.length + item.expectedBenefit.length + 12;
        // No dangling evidenceRefs on opportunities
        for (const ref of item.evidenceRefs) {
          expect(signalIds.has(ref)).toBe(true);
        }
      } else if (item.kind === 'guidance') {
        renderedChars += item.guidanceType.length + item.text.length + 12;
      }
    }
    expect(renderedChars).toBeLessThanOrEqual(ROUTINE_MAX_RENDERED_CHARS);
  });

  it('rejects pre-aborted, mid-flight aborted, inactive, and invalid-timestamp collections', async () => {
    const anchor = '2026-04-06T00:00:00Z';
    const now = '2026-04-06T06:00:00.000Z';
    const binding = makeBinding({ key: 'b-1', target: 2, timezone: 'UTC' });
    const inspection = makeInspection([binding], [makeTask(binding, anchor)]);
    const snapshot = makeSnapshot();

    // Pre-aborted skips inspect
    const inspectPre = vi.fn(async () => inspection);
    const preAborted = new AbortController();
    preAborted.abort();
    const contributorPre = createRoutineIntelligenceContributor({
      readApplied: () => snapshot,
      verifySourceTenancy: () => ({ scope: 'personal', profileName: 'assistant', generation: 1 }),
      inspect: inspectPre,
      taskProgress,
      isActive: () => true,
    });
    expect(
      (await contributorPre.collect({ authority: makeAuthority(), now, signal: preAborted.signal })).items,
    ).toEqual([]);
    expect(inspectPre).not.toHaveBeenCalled();

    // Inactive skips inspect
    const inspectInactive = vi.fn(async () => inspection);
    const contributorInactive = createRoutineIntelligenceContributor({
      readApplied: () => snapshot,
      verifySourceTenancy: () => ({ scope: 'personal', profileName: 'assistant', generation: 1 }),
      inspect: inspectInactive,
      taskProgress,
      isActive: () => false,
    });
    expect(
      (
        await contributorInactive.collect({
          authority: makeAuthority(),
          now,
          signal: new AbortController().signal,
        })
      ).items,
    ).toEqual([]);
    expect(inspectInactive).not.toHaveBeenCalled();

    // Mid-flight abort discards late result
    const midAbort = new AbortController();
    const contributorMid = createRoutineIntelligenceContributor({
      readApplied: () => snapshot,
      verifySourceTenancy: () => ({ scope: 'personal', profileName: 'assistant', generation: 1 }),
      inspect: async () => {
        midAbort.abort();
        return inspection;
      },
      taskProgress,
      isActive: () => true,
    });
    expect((await contributorMid.collect({ authority: makeAuthority(), now, signal: midAbort.signal })).items).toEqual(
      [],
    );

    // Invalid timestamp fails closed
    const badNow = await contributorPre.collect({
      authority: makeAuthority(),
      now: 'not-a-date',
      signal: new AbortController().signal,
    });
    expect(badNow.items).toEqual([]);
  });

  it('does not emit already-in-progress suppression for pending not-yet-started work', async () => {
    const anchor = '2026-04-06T00:00:00Z';
    const now = '2026-04-06T02:00:00.000Z'; // early in day
    const binding = makeBinding({ key: 'b-early', target: 2, timezone: 'UTC' });
    const inspection = makeInspection([binding], [makeTask(binding, anchor, { status: 'pending' })]);
    const snapshot = makeSnapshot();
    const contributor = createRoutineIntelligenceContributor({
      readApplied: () => snapshot,
      verifySourceTenancy: () => ({ scope: 'personal', profileName: 'assistant', generation: 1 }),
      inspect: async () => inspection,
      taskProgress,
      isActive: () => true,
    });
    const batch = await contributor.collect({
      authority: makeAuthority(),
      now,
      signal: new AbortController().signal,
    });
    expect(batch.items.some((item) => item.kind === 'suppression')).toBe(false);
    expect(batch.items.some((item) => item.kind === 'signal')).toBe(true);
  });
});
