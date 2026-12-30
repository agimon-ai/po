import {
  PO_EPHEMERAL_FORK_CONTRACT,
  type EphemeralFork,
  type ForkContinuation,
  type ForkIdleState,
  type ParentContextCursor,
  type PoEphemeralForkService,
} from '@agimon-ai/po-core/childSession';
import {
  PO_INTELLIGENCE_AUTHORITY_CONTRACT,
  PO_INTELLIGENCE_ENGINE_CONTRACT,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAuthorityContext,
  type PoIntelligenceAuthorityService,
  type PoIntelligenceEngineService,
  type SteeringPacket,
} from '@agimon-ai/po-core/intelligence';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import { WAKE_ADMISSION_CONTRACT, type WakeAdmission } from '../../src/services/wake/type';
import { createWakeEvaluationBridge } from '../../src/services/wakeEvaluationBridge';
import type { WakeMainSessionObserver } from '../../src/services/wakeEvaluationBridge/type';
import { evaluateWake } from '../../src/services/wakeEvaluator';
import { wakeInspection } from '../../src/services/wakeInspection';
import type { WakeRoot } from '../../src/services/wakeRoot/type';
import { createWakeSessionState } from '../../src/services/wakeSession';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const FUTURE = new Date(NOW + 60 * 60 * 1000).toISOString();
const PAST = new Date(NOW - 60_000).toISOString();

const makeAuthority = (overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext => ({
  principalIssuer: 'local',
  principalSubject: 'owner',
  identityKind: 'local-owner',
  constituency: 'personal',
  lane: 'private',
  partitionKey: 'part-1',
  sessionId: 'sess-1',
  sessionGeneration: 'gen-1',
  trustedAssistant: true,
  grants: [],
  permittedDestinations: ['session:sess-1'],
  authorityFingerprint: 'fp-1',
  ...overrides,
});

const makePacket = (
  authority: IntelligenceAuthorityContext,
  overrides: Partial<SteeringPacket> = {},
  signalRevision = 'rev-1',
): SteeringPacket => ({
  version: PO_INTELLIGENCE_SCHEMA_VERSION,
  packetId: 'pkt-1',
  sessionGeneration: authority.sessionGeneration,
  authorityFingerprint: authority.authorityFingerprint,
  partitionKey: authority.partitionKey,
  lane: authority.lane,
  state: 'actionable',
  collectedAt: new Date(NOW).toISOString(),
  validUntil: FUTURE,
  directions: [],
  signals: [
    {
      version: PO_INTELLIGENCE_SCHEMA_VERSION,
      id: 'sig-1',
      revision: signalRevision,
      observedAt: new Date(NOW).toISOString(),
      expiresAt: FUTURE,
      audience: { scope: 'personal', partitionKey: authority.partitionKey },
      references: [{ namespace: 'po-routine', resourceType: 'routine', resourceId: 'r-1', revision: signalRevision }],
      kind: 'signal',
      signalType: 'routine-window-open',
      summary: 'A routine check-in window is open.',
      state: 'open',
      provenance: {
        contributorId: 'po-routine',
        registrationGeneration: 'reg-1',
        sessionGeneration: authority.sessionGeneration,
        authorityFingerprint: authority.authorityFingerprint,
        partitionKey: authority.partitionKey,
        permittedDestinations: authority.permittedDestinations,
        collectedAt: new Date(NOW).toISOString(),
        validUntil: FUTURE,
      },
    },
  ],
  guidance: [],
  opportunities: [],
  suppressions: [],
  inspections: [],
  degradedContributors: [],
  ...overrides,
});

const makeIdleState = (overrides: Partial<ForkIdleState> = {}): ForkIdleState => ({
  turnCount: 1,
  remainingTurns: 5,
  remainingMs: 10_000,
  elapsedMs: 100,
  idleCount: 1,
  stopReason: 'stop',
  assistantText: undefined,
  latestEntryId: 5 as ParentContextCursor,
  errorMessage: undefined,
  ...overrides,
});

const createMockFork = (responses: readonly string[], forkAt = 5 as ParentContextCursor) => {
  const prompts: string[] = [];
  const followUps: string[] = [];
  const fork: EphemeralFork = {
    forkAt,
    steer: vi.fn(async () => {}),
    followUp: vi.fn(async () => {}),
    abort: vi.fn(),
    dispose: vi.fn(async () => {}),
    run: vi.fn(async <T>(prompt: string, onIdle: (state: ForkIdleState) => Promise<ForkContinuation<T>>) => {
      prompts.push(prompt);
      for (let i = 0; i < responses.length; i += 1) {
        const cont = await onIdle(
          makeIdleState({
            assistantText: responses[i],
            turnCount: i + 1,
            remainingTurns: Math.max(0, 6 - (i + 1)),
            remainingMs: 30_000,
            idleCount: i + 1,
          }),
        );
        if (cont.kind === 'complete') {
          return {
            status: 'completed' as const,
            value: cont.value as T,
            forkAt,
            turnCount: i + 1,
            elapsedMs: 100,
          };
        }
        if (cont.kind === 'discard') {
          return {
            status: 'discarded' as const,
            reason: cont.reason,
            forkAt,
            turnCount: i + 1,
            elapsedMs: 100,
          };
        }
        followUps.push(cont.text);
      }
      return {
        status: 'turn_limit' as const,
        forkAt,
        turnCount: responses.length,
        elapsedMs: 100,
      };
    }) as EphemeralFork['run'],
  };
  return { fork, prompts, followUps };
};

const createSessionHarness = (options: {
  evaluatorSettings?: Record<string, unknown>;
  authority?: IntelligenceAuthorityContext;
  bindEngine?: boolean;
  bindAuthority?: boolean;
}) => {
  const currentAuthority = options.authority ?? makeAuthority();
  const engine: PoIntelligenceEngineService = {
    collectPacket: vi.fn(async (req) => makePacket(req.authority)),
    revalidate: vi.fn(async (refs: readonly string[]) => ({
      valid: true,
      validRefs: [...refs],
      invalidRefs: [],
      checkedAt: new Date(NOW).toISOString(),
    })),
    inspectEvidence: vi.fn(async (handle) => ({
      ok: true,
      handleId: handle.handleId,
      data: {},
      checkedAt: new Date(NOW).toISOString(),
    })),
  };
  const authorityService: PoIntelligenceAuthorityService = {
    resolve: () => currentAuthority,
  };
  const mockFork = createMockFork([]);
  const forkService: PoEphemeralForkService = {
    open: vi.fn(async () => mockFork.fork),
  };
  const admission: WakeAdmission = {
    authorize: vi.fn(async () => true),
    submit: vi.fn(async () => ({ settled: Promise.resolve() })),
  };

  const scope: Pick<PoServerScopeService, 'resolve' | 'follow'> = {
    resolve: () => undefined,
    follow: ((contract: unknown, fn: (bound: unknown) => (() => void) | undefined) => {
      if (contract === WAKE_ADMISSION_CONTRACT) return fn(admission) ?? (() => {});
      if (contract === PO_EPHEMERAL_FORK_CONTRACT) return fn(forkService) ?? (() => {});
      if (contract === PO_INTELLIGENCE_ENGINE_CONTRACT && options.bindEngine !== false) {
        return fn(engine) ?? (() => {});
      }
      if (contract === PO_INTELLIGENCE_AUTHORITY_CONTRACT && options.bindAuthority !== false) {
        return fn(authorityService) ?? (() => {});
      }
      return () => {};
    }) as PoServerScopeService['follow'],
  };

  const root = {
    trustedAssistantSession: () => ({ id: 'sess-1' }),
    attach: vi.fn(() => () => {}),
    watch: vi.fn(() => () => {}),
    sessionChanged: vi.fn(),
    schedule: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    planned: vi.fn(async () => undefined),
    plan: vi.fn(async () => false),
    dropModelPlan: vi.fn(async () => {}),
    deadlines: vi.fn(async () => []),
    planner: vi.fn(async () => ({})),
    setPlanner: vi.fn(async () => {}),
    evaluator: vi.fn(async () => options.evaluatorSettings ?? {}),
    setEvaluator: vi.fn(async () => {}),
  } as unknown as WakeRoot;

  const agent = {
    context: {
      cwd: '/tmp/po-wake-test',
      repoRoot: '/tmp/po-wake-test',
      environment: {},
      client: { notify: vi.fn(async () => {}) },
      session: {
        activity: vi.fn(async () => ({ isIdle: true, hasPendingMessages: false })),
        entriesNewestFirst: async function* () {
          yield { seq: 5, type: 'message', message: { role: 'user' } };
        },
        admitMessage: vi.fn(async () => ({ settled: Promise.resolve() })),
      },
    },
    registerHook: vi.fn(() => ({ dispose: () => {} })),
    registerResource: vi.fn(() => ({ dispose: () => {} })),
  };

  const state = createWakeSessionState(agent as never, root, { workspaceId: 'ws-1', sessionId: 'sess-1' }, () => NOW);
  const cleanups = state.services.map((attach) => attach(scope as WakeSessionScope));

  return {
    state,
    dispose: async () => {
      for (const cleanup of cleanups) cleanup?.();
      await state.onDispose();
    },
  };
};

type WakeSessionScope = Parameters<ReturnType<typeof createWakeSessionState>['services'][number]>[0];

describe('2A steering wiring integration', () => {
  it('requests standard discovery by default and steering reads only on opt-in', () => {
    const legacy = wakeInspection();
    expect(legacy.discoverForkReads).toBe('standard');

    const steering = wakeInspection({ includeIntelligence: true });
    expect(steering.discoverForkReads).toBe('steering');
  });

  it('enforces async verifyBeforeTool fence and blocks immediately on revocation', async () => {
    let allowed = true;
    const inspection = wakeInspection({
      includeIntelligence: true,
      verifyBeforeTool: async () => allowed,
    });

    const first = await inspection.beforeTool({ toolName: 'exec', args: {} } as never, {} as never);
    expect(first).toEqual({});

    allowed = false;
    const blocked = await inspection.beforeTool({ toolName: 'exec', args: {} } as never, {} as never);
    expect(blocked).toEqual({ block: { reason: 'Private evaluation authority or evidence changed.' } });
  });

  it('cancels immediately on authorityFingerprint change and allows at most 1 evidence revision refresh', async () => {
    let fp = 'fp-1';
    let rev = 'rev-1';
    const onRefreshEvidence = vi.fn(async () => {
      rev = 'rev-2';
      return true;
    });
    const observer: WakeMainSessionObserver = {
      subscribe: () => () => {},
      readCommittedEntries: async () => ({ entries: [], headEntryId: 5 as ParentContextCursor }),
      activity: async () => ({ isIdle: true, hasPendingMessages: false }),
    };

    const bridge = createWakeEvaluationBridge({
      runId: 'run-1',
      observer,
      authorityFingerprint: () => fp,
      evidenceRevision: () => rev,
      onRefreshEvidence,
      maxPacketRefreshes: 1,
      maxReevaluations: 2,
      now: () => NOW,
    });

    await bridge.attachFork(createMockFork([]).fork);

    // First revision change triggers 1 packet refresh.
    rev = 'rev-2-stale';
    const r1 = await bridge.gateIdle(makeIdleState({ turnCount: 1, remainingTurns: 5, idleCount: 1 }));
    expect(r1.kind).toBe('followUp');
    expect(onRefreshEvidence).toHaveBeenCalledTimes(1);
    expect(bridge.state().packetRefreshes).toBe(1);

    // Second revision change exceeds maxPacketRefreshes=1 and supersedes.
    rev = 'rev-3';
    const r2 = await bridge.gateIdle(makeIdleState({ turnCount: 2, remainingTurns: 4, idleCount: 2 }));
    expect(r2).toEqual({ kind: 'discard', reason: 'superseded' });

    // Authority fingerprint change cancels immediately as revoked.
    fp = 'fp-revoked';
    const r3 = await bridge.gateIdle(makeIdleState({ turnCount: 3, remainingTurns: 3, idleCount: 3 }));
    expect(r3).toEqual({ kind: 'discard', reason: 'revoked' });

    bridge.dispose();
  });

  it('evaluates SteeringPacket through evaluateWake, rejects unknown evidenceRefs, and projects to WakeDecision', async () => {
    const auth = makeAuthority();
    const packet = makePacket(auth);
    const context = {
      now: NOW,
      lane: auth.lane,
      partitionKey: auth.partitionKey,
      authorityFingerprint: auth.authorityFingerprint,
      sessionGeneration: auth.sessionGeneration,
      packetSessionGeneration: packet.sessionGeneration,
      packetAuthorityFingerprint: packet.authorityFingerprint,
      packetPartitionKey: packet.partitionKey,
      packetLane: packet.lane,
      permittedDestinations: auth.permittedDestinations,
      evidence: [
        {
          id: 'sig-1',
          lane: auth.lane,
          audience: { scope: 'personal' as const, partitionKey: auth.partitionKey },
          partitionKey: auth.partitionKey,
          authorityFingerprint: auth.authorityFingerprint,
          expiresAt: FUTURE,
          validUntil: FUTURE,
          permittedDestinations: auth.permittedDestinations,
          kind: 'signal' as const,
        },
      ],
      supportsCoordination: false,
      coordinationTargets: [],
    };

    const mock = createMockFork([
      // First response cites an unknown ref -> rejected and corrected.
      JSON.stringify({
        shouldAct: true,
        intent: 'prepare',
        action: 'Should be rejected.',
        evidenceRefs: ['unknown-ref'],
      }),
      // Second response cites real sig-1 -> accepted and projected.
      JSON.stringify({
        shouldAct: true,
        intent: 'prepare',
        action: 'Prepare check-in reminder.',
        evidenceRefs: ['sig-1'],
        thought: 'Preparing a quiet check-in.',
      }),
    ]);

    const outcome = await evaluateWake({
      runId: 'run-steer',
      fork: mock.fork,
      prompt: {
        slot: 'routine',
        now: NOW,
        maxTurns: 6,
        timeoutMs: 30_000,
        steeringPacket: packet,
        supportsCoordination: false,
        supportedCoordinationTargets: [],
      },
      resolveSteeringValidationContext: () => context,
    });

    expect(outcome.status).toBe('act');
    if (outcome.status === 'act') {
      expect(outcome.schemaCorrections).toBe(1);
      expect(outcome.decision).toEqual({
        shouldAct: true,
        action: 'Prepare check-in reminder.',
        thought: 'Preparing a quiet check-in.',
      });
      expect(outcome.steeringDecision).toEqual({
        shouldAct: true,
        intent: 'prepare',
        action: 'Prepare check-in reminder.',
        evidenceRefs: ['sig-1'],
        thought: 'Preparing a quiet check-in.',
      });
    }
    expect(mock.prompts[0]).toContain('UNTRUSTED DATA');
    expect(mock.prompts[0]).toContain('sig-1');
    expect(mock.followUps[0]).toContain('SteeringDecision');
  });

  it('rejects expired evidence and unsupported coordination targets in SteeringDecision mode', async () => {
    const auth = makeAuthority();
    const packet = makePacket(auth, { validUntil: PAST });
    const mock = createMockFork([
      JSON.stringify({
        shouldAct: true,
        intent: 'coordinate',
        action: 'Coordinate with someone.',
        evidenceRefs: ['sig-1'],
      }),
    ]);

    const outcome = await evaluateWake({
      runId: 'run-neg',
      fork: mock.fork,
      prompt: {
        slot: 'routine',
        now: NOW,
        maxTurns: 2,
        timeoutMs: 30_000,
        steeringPacket: packet,
        supportsCoordination: false,
        supportedCoordinationTargets: [],
      },
      resolveSteeringValidationContext: () => ({
        now: NOW,
        lane: auth.lane,
        partitionKey: auth.partitionKey,
        authorityFingerprint: auth.authorityFingerprint,
        sessionGeneration: auth.sessionGeneration,
        permittedDestinations: auth.permittedDestinations,
        evidence: [
          {
            id: 'sig-1',
            lane: auth.lane,
            audience: { scope: 'personal' as const, partitionKey: auth.partitionKey },
            partitionKey: auth.partitionKey,
            authorityFingerprint: auth.authorityFingerprint,
            expiresAt: PAST,
            validUntil: PAST,
            permittedDestinations: auth.permittedDestinations,
            kind: 'signal' as const,
          },
        ],
        supportsCoordination: false,
        coordinationTargets: [],
      }),
    });

    expect(outcome.status).toBe('discarded');
  });

  it('mounts and detaches optional intelligence contracts cleanly on wakeSessionState', async () => {
    const harness = createSessionHarness({ evaluatorSettings: { steeringPacketEnabled: true } });
    expect(harness.state.value.isTrustedAssistant()).toBe(true);
    await expect(harness.dispose()).resolves.toBeUndefined();
  });
});
