import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { describe, expect, it } from 'vitest';

import {
  createObjectiveIntelligenceContributor,
  createSessionObjectiveIntelligenceOptions,
  isVerifiedObjectiveTenancyAllowedForAuthority,
  mountObjectiveIntelligence,
} from '../../../src/services/objectiveIntelligence';
import { projectObjectives, sameObjectiveWindow } from '../../../src/services/objectiveProjection';
import { OBJECTIVE_PROFILE, type AppliedSelection } from '../../../src/services/objectives/type';
import type { ObjectiveStatus } from '../../../src/services/objectives/type';

const BASE_TIME = Date.parse('2026-12-21T10:00:00.000Z');
const ONE_HOUR = 3_600_000;
const ONE_DAY = 86_400_000;

function makeStatus(overrides: Partial<ObjectiveStatus> = {}): ObjectiveStatus {
  return {
    selectionKey: 'sel-1',
    profileName: 'ops-reporter',
    objectives: [
      {
        id: 'daily-kpi',
        measure: 'Verified KPI summary',
        unit: 'reports',
        target: 4,
        doneCondition: '4 verified reports logged',
        requiredEvidence: 'receipt',
        deadline: '2026-12-21T23:59:59.000Z',
        definitionToken: 'def-kpi-v1',
        windowId: `${BASE_TIME - 4 * ONE_HOUR}:${BASE_TIME + 4 * ONE_HOUR}`,
        start: BASE_TIME - 4 * ONE_HOUR,
        end: BASE_TIME + 4 * ONE_HOUR,
        actual: 3,
        gap: '1 reports require evidence',
        met: false,
      },
    ],
    ...overrides,
  };
}

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'https://issuer.example',
    principalSubject: 'alice',
    identityKind: 'hosted',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'person:alice',
    workspaceId: 'ws-ops',
    sessionId: 'sess-ops',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['session:sess-ops'],
    authorityFingerprint: 'fp-1',
    ...overrides,
  };
}

describe('objectiveProjection', () => {
  it('projects open, closing-soon, met, and missed windows with strict identity kind', () => {
    const status = makeStatus({
      objectives: [
        makeStatus().objectives[0]!, // 4h left -> closing-soon
        {
          ...makeStatus().objectives[0]!,
          id: 'weekly-audit',
          definitionToken: 'def-audit-v1',
          end: BASE_TIME + 3 * ONE_DAY,
          windowId: `${BASE_TIME - ONE_HOUR}:${BASE_TIME + 3 * ONE_DAY}`,
          actual: 1,
          target: 2,
          met: false,
        },
        {
          ...makeStatus().objectives[0]!,
          id: 'done-kpi',
          definitionToken: 'def-done-v1',
          actual: 4,
          target: 4,
          gap: '',
          met: true,
        },
        {
          ...makeStatus().objectives[0]!,
          id: 'missed-kpi',
          definitionToken: 'def-missed-v1',
          end: BASE_TIME - ONE_HOUR,
          windowId: `${BASE_TIME - 5 * ONE_HOUR}:${BASE_TIME - ONE_HOUR}`,
          actual: 2,
          target: 4,
          met: false,
        },
      ],
    });

    const projection = projectObjectives({ now: BASE_TIME, status });
    expect(projection.objectives).toHaveLength(4);

    const byId = new Map(projection.objectives.map((o) => [o.objectiveId, o]));
    expect(byId.get('daily-kpi')?.identityKind).toBe('profile-objective');
    expect(byId.get('daily-kpi')?.state).toBe('closing-soon');
    expect(byId.get('daily-kpi')?.remaining).toBe(1);

    expect(byId.get('weekly-audit')?.state).toBe('open');
    expect(byId.get('done-kpi')?.state).toBe('met');
    expect(byId.get('done-kpi')?.suppressionReason).toBe('already-completed');
    expect(byId.get('missed-kpi')?.state).toBe('missed');
  });

  it('classifies receipt freshness strictly for matching objective, definitionToken, and window', () => {
    const obj = makeStatus().objectives[0]!;
    const current = projectObjectives({
      now: BASE_TIME,
      status: makeStatus({
        receipt: {
          objectiveId: obj.id,
          definitionToken: obj.definitionToken,
          window: obj.windowId,
          runId: 'run-1',
          actual: 3,
          evidenceRef: 'ev-1',
          receiptId: 'rec-1',
          recordedAt: BASE_TIME - 1000,
          late: false,
        },
      }),
    });
    expect(current.objectives[0]?.receiptFreshness).toBe('current');
    expect(current.objectives[0]?.lastReceipt?.receiptId).toBe('rec-1');

    const late = projectObjectives({
      now: BASE_TIME,
      status: makeStatus({
        receipt: {
          objectiveId: obj.id,
          definitionToken: obj.definitionToken,
          window: obj.windowId,
          runId: 'run-2',
          actual: 1,
          evidenceRef: 'ev-2',
          receiptId: 'rec-2',
          recordedAt: BASE_TIME,
          late: true,
        },
      }),
    });
    expect(late.objectives[0]?.receiptFreshness).toBe('late');

    const mismatched = projectObjectives({
      now: BASE_TIME,
      status: makeStatus({
        receipt: {
          objectiveId: obj.id,
          definitionToken: 'other-def',
          window: obj.windowId,
          runId: 'run-3',
          actual: 1,
          evidenceRef: 'ev-3',
          receiptId: 'rec-3',
          recordedAt: BASE_TIME,
          late: false,
        },
      }),
    });
    expect(mismatched.objectives[0]?.receiptFreshness).toBe('none');
    expect(mismatched.objectives[0]?.lastReceipt).toBeUndefined();
  });

  it('binds task-to-objective links strictly by exact objectiveId equality', () => {
    const projection = projectObjectives({
      now: BASE_TIME,
      status: makeStatus(),
      taskLinks: [
        { taskId: 'task-exact', objectiveId: 'daily-kpi', revision: 'r2', state: 'ready' },
        { taskId: 'task-similar', objectiveId: 'Daily-KPI', revision: 'r1' },
        { taskId: 'task-title-match', objectiveId: 'Verified KPI summary', revision: 'r1' },
      ],
    });
    const links = projection.objectives[0]?.explicitTaskLinks ?? [];
    expect(links).toHaveLength(1);
    expect(links[0]).toEqual({
      identityKind: 'task-objective-link',
      taskId: 'task-exact',
      objectiveId: 'daily-kpi',
      revision: 'r2',
      state: 'ready',
    });
  });

  it('applies waitingObjectiveWindow and already-handled suppressions accurately', () => {
    const obj = makeStatus().objectives[0]!;
    expect(
      sameObjectiveWindow(
        { id: obj.id, start: obj.start, end: obj.end },
        { id: obj.id, start: obj.start, end: obj.end },
      ),
    ).toBe(true);
    expect(
      sameObjectiveWindow(
        { id: obj.id, start: obj.start, end: obj.end },
        { id: obj.id, start: obj.start, end: obj.end + 1 },
      ),
    ).toBe(false);

    const waiting = projectObjectives({
      now: BASE_TIME,
      status: makeStatus(),
      waitingObjectiveWindows: [{ id: obj.id, start: obj.start, end: obj.end }],
    });
    expect(waiting.objectives[0]?.waitingObjectiveWindow).toBe(true);
    expect(waiting.objectives[0]?.suppressionReason).toBe('waiting-on-dependency');

    const nonMatchingWindow = projectObjectives({
      now: BASE_TIME,
      status: makeStatus(),
      waitingObjectiveWindows: [{ id: obj.id, start: obj.start, end: obj.end + 1000 }],
    });
    expect(nonMatchingWindow.objectives[0]?.waitingObjectiveWindow).toBe(false);
    expect(nonMatchingWindow.objectives[0]?.suppressionReason).toBeUndefined();

    const handled = projectObjectives({
      now: BASE_TIME,
      status: makeStatus(),
      handledObjectiveKeys: [`${obj.id}:${obj.windowId}`],
    });
    expect(handled.objectives[0]?.alreadyHandled).toBe(true);
    expect(handled.objectives[0]?.suppressionReason).toBe('recently-addressed');
  });

  it('emits objective signal, direction, and opportunity with po-network ref namespace for compatibility', async () => {
    const contributor = createObjectiveIntelligenceContributor({
      readVerifiedTenancy: () => ({
        scope: 'personal',
        profileName: 'ops-reporter',
        principalIssuer: 'https://issuer.example',
        principalSubject: 'alice',
      }),
      readStatus: () => makeStatus(),
      readTaskLinks: () => [{ taskId: 'task-1', objectiveId: 'daily-kpi' }],
    });

    const batch = await contributor.collect({
      authority: makeAuthority(),
      now: new Date(BASE_TIME).toISOString(),
      signal: new AbortController().signal,
    });

    expect(batch.items.map((i) => i.kind)).toEqual(['signal', 'direction', 'opportunity']);
    for (const item of batch.items) {
      expect(item.references[0]?.namespace).toBe('po-network');
      expect(item.references[0]?.resourceType).toBe('profile-objective');
    }
    expect(batch.items[0]?.correlationKeys).toEqual(
      expect.arrayContaining([
        { namespace: 'po-network', kind: 'profile-objective', value: 'daily-kpi' },
        { namespace: 'po-task', kind: 'task-objective-link', value: 'task-1->daily-kpi' },
      ]),
    );
  });

  it('validates personal and org-seat verified objective tenancy strictly and returns delta when unchanged', async () => {
    const personalAuth = makeAuthority();
    const orgAuth = makeAuthority({
      lane: 'organizational',
      constituency: 'org-seat',
      seatId: 'seat-1',
      workspaceId: 'ws-ops',
      sessionId: 'sess-ops',
    });

    expect(isVerifiedObjectiveTenancyAllowedForAuthority(undefined, personalAuth)).toBe(false);
    expect(isVerifiedObjectiveTenancyAllowedForAuthority({ scope: 'personal', profileName: '   ' }, personalAuth)).toBe(
      false,
    );
    expect(
      isVerifiedObjectiveTenancyAllowedForAuthority(
        { scope: 'personal', profileName: 'ops-reporter', principalIssuer: 'https://other' },
        personalAuth,
      ),
    ).toBe(false);
    expect(
      isVerifiedObjectiveTenancyAllowedForAuthority(
        { scope: 'personal', profileName: 'ops-reporter', principalSubject: 'bob' },
        personalAuth,
      ),
    ).toBe(false);
    expect(
      isVerifiedObjectiveTenancyAllowedForAuthority({ scope: 'personal', profileName: 'ops-reporter' }, orgAuth),
    ).toBe(false);
    expect(
      isVerifiedObjectiveTenancyAllowedForAuthority(
        {
          scope: 'org-seat',
          profileName: 'org-ops',
          orgProfileId: 'op-1',
          version: 1,
          workspaceId: 'ws-ops',
          sessionId: 'sess-ops',
          seatId: 'seat-1',
        },
        orgAuth,
        'org-ops',
      ),
    ).toBe(true);
    expect(
      isVerifiedObjectiveTenancyAllowedForAuthority(
        {
          scope: 'org-seat',
          profileName: 'org-ops',
          orgProfileId: 'op-1',
          version: 1,
          workspaceId: 'ws-ops',
          sessionId: 'sess-ops',
          seatId: 'seat-other',
        },
        orgAuth,
      ),
    ).toBe(false);

    const contributor = createObjectiveIntelligenceContributor({
      readVerifiedTenancy: () => ({
        scope: 'org-seat',
        profileName: 'ops-reporter',
        orgProfileId: 'op-1',
        version: 1,
        workspaceId: 'ws-ops',
        sessionId: 'sess-ops',
        seatId: 'seat-1',
      }),
      readStatus: () => makeStatus(),
      readWaitingObjectiveWindows: () => [
        { id: 'daily-kpi', start: BASE_TIME - 4 * ONE_HOUR, end: BASE_TIME + 4 * ONE_HOUR },
      ],
    });

    const first = await contributor.collect({
      authority: orgAuth,
      now: new Date(BASE_TIME).toISOString(),
      signal: new AbortController().signal,
    });
    expect(first.items.map((i) => i.kind)).toEqual(['signal', 'suppression']);
    expect(first.items[0]?.audience.scope).toBe('org-seat');

    const delta = await contributor.collect({
      authority: orgAuth,
      now: new Date(BASE_TIME).toISOString(),
      cursor: first.nextCursor,
      signal: new AbortController().signal,
    });
    expect(delta.isDelta).toBe(true);
    expect(delta.items).toEqual([]);
  });

  it('wires createSessionObjectiveIntelligenceOptions and mountObjectiveIntelligence with authority gating', async () => {
    const appliedController = new AbortController();
    const applied: AppliedSelection = {
      profileName: 'ops-reporter',
      signal: appliedController.signal,
      generation: 1,
    };
    const verified = {
      scope: 'personal' as const,
      profileName: 'ops-reporter',
      principalIssuer: 'https://issuer.example',
      principalSubject: 'alice',
    };
    const scope = {
      resolve: (contract: unknown) =>
        contract === OBJECTIVE_PROFILE
          ? {
              readApplied: () => applied,
              verifyAppliedTenancy: () => verified,
            }
          : undefined,
      follow: (_contract: unknown, fn: (intel: unknown) => () => void) =>
        fn({
          register: () => ({ dispose: () => undefined }),
        }),
    };
    const opts = createSessionObjectiveIntelligenceOptions({
      parts: {
        agent: { context: { sessionId: 'sess-ops' } } as never,
        host: { context: { sessionId: 'sess-ops', workspaceId: 'ws-ops' } } as never,
        scope: scope as never,
      },
      getActiveObjectives: () => ({ status: async () => makeStatus() }) as never,
      readTaskLinks: () => [{ taskId: 't-1', objectiveId: 'daily-kpi' }],
      readWaitingObjectiveWindows: () => [],
      readHandledObjectiveKeys: () => [],
    });

    const signal = new AbortController().signal;
    const auth = makeAuthority();
    expect(await opts.readVerifiedTenancy?.(auth, signal)).toEqual(verified);
    expect((await opts.readStatus?.(auth, signal))?.profileName).toBe('ops-reporter');
    expect(await opts.readTaskLinks?.(auth, signal)).toHaveLength(1);
    expect(await opts.readWaitingObjectiveWindows?.(auth, signal)).toEqual([]);
    expect(await opts.readHandledObjectiveKeys?.(auth, signal)).toEqual([]);

    // Mismatched authority / untrusted assistant fails closed
    expect(await opts.readStatus?.(makeAuthority({ trustedAssistant: false }), signal)).toBeUndefined();
    expect(await opts.readStatus?.(makeAuthority({ sessionId: 'other' }), signal)).toBeUndefined();
    expect(await opts.readStatus?.(makeAuthority({ workspaceId: 'ws-other' }), signal)).toBeUndefined();

    // Mount and dispose
    const stop = mountObjectiveIntelligence({ scope: scope as never, signal }, opts);
    stop();
  });
});
