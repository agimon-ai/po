import { PO_REVIEW_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import {
  PO_APPROVAL_CONTRACT,
  type PoApprovalDecisionStatus,
  type PoApprovalService,
} from '@agimon-ai/po-core/approval';
import { PO_BACKGROUND_WORK_CONTRACT, type PoBackgroundWorkService } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type {
  PoHeadlessEventName,
  PoHeadlessExecutionContext,
  PoHeadlessHostService,
  PoHeadlessSelection,
} from '@agimon-ai/po-core/headless';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import {
  PO_REVIEW_ACTIVITY_CONTRACT,
  PO_REVIEW_CONTRACT,
  type PoReviewActivityService,
  type PoReviewService,
  type ReviewerRegistration,
  type ReviewResult,
} from '@agimon-ai/po-core/review';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createGoal } from '../../src/models/stateMachine';
import { createGoalServer } from '../../src/services/goalServer';
import type { ActiveGoal } from '../../src/types/goal';
import type { GoalHistoryEntry } from '../../src/types/history';
const testPath = createNodePlatform().path;

type GoalApi = {
  current(): Promise<{ id: string } | null>;
  complete(
    input: unknown,
  ): Promise<{ id: string; score?: number; verdict: string; failedCriteria?: string[]; approvalId?: string }>;
  block(input: unknown): Promise<{ id: string; score?: number; verdict: string }>;
};

async function createFixture(initialGoal: ActiveGoal) {
  let selection: PoHeadlessSelection = {
    preset: 'copilot',
    activeLayers: [],
    domains: [],
    state: { mode: ['goal'] },
  };
  const entries: Record<string, unknown>[] = [
    { type: 'custom', customType: 'goal-state', data: { goal: initialGoal } },
  ];
  const background: PoBackgroundWorkService = {
    generation: 'bg-1',
    register: vi.fn(),
    snapshot: vi.fn(() => ({ items: [], errors: [] })),
  };
  const history = {
    archive: vi.fn(async (entry: GoalHistoryEntry) => entry),
    list: vi.fn(async () => []),
    remove: vi.fn(async () => undefined),
    restart: vi.fn(),
  };
  const execution = {
    cwd: '/test/repo',
    repoRoot: '/test/repo',
    sessionId: 'review-session',
    environment: {},
    get selection() {
      return selection;
    },
    client: { notify: vi.fn(), request: vi.fn().mockResolvedValue(true), setStatus: vi.fn() },
    session: {
      started: true,
      conversationId: 'lane-1',
      entries: async () => [...entries],
      entriesNewestFirst: async function* () {
        for (let i = entries.length - 1; i >= 0; i -= 1) yield entries[i]!;
      },
      customSnapshot: async (customType: string) => ({
        available: true,
        entry: [...entries].reverse().find((e) => e.type === 'custom' && e.customType === customType),
      }),
      appendCustomEntry: async (customType: string, data: unknown) => {
        entries.push({ type: 'custom', customType, data });
      },
      admitPrompt: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      activity: vi.fn().mockResolvedValue({ isIdle: false, hasPendingMessages: false }),
      tokenSnapshot: vi.fn().mockResolvedValue({ available: true, totalTokens: 0 }),
    },
  } as unknown as PoHeadlessExecutionContext;

  const host = {
    context: execution,
    assertActive: vi.fn(),
    subscribeSelection: vi.fn(() => () => undefined),
    changeSelection: async (change: { axis: 'state'; key: string; values: string[] }) => {
      selection = { ...selection, state: { ...selection.state, [change.key]: change.values } };
    },
  } as unknown as PoHeadlessHostService;

  const server = createGoalServer(host, testPath, history);
  const root = await PoServerScope.open('session');
  let namespace: PoCodemodeNamespace | undefined;
  await root.bind(PO_CODEMODE_CONTRACT, {
    register(_owner: string, ns: PoCodemodeNamespace) {
      if (ns.name === 'goal') namespace = ns;
      return { dispose: () => undefined };
    },
  } as never);
  await root.bind(PO_BACKGROUND_WORK_CONTRACT, background);
  await root.bind(
    PO_MODEL_PROMPTS_CONTRACT,
    createModelPromptService({
      layers: { read: async () => ({}), write: async () => undefined } as never,
      writable: true,
    }),
  );
  await root.bind(PO_REVIEW_CONFIG_CONTRACT, {
    resolveFeature: () => ({ enabled: true, models: [] }),
  } as never);

  const detach = server.attach(root);
  await Effect.runPromise(server.restoreOnReload);

  const emit = async (event: PoHeadlessEventName, payload: Record<string, unknown> = {}) => {
    for (const hook of server.hooks) {
      if (hook.event === event) await hook.handle(payload as never, execution);
    }
  };
  await emit('session_ready');
  await emit('agent_start', { runId: 'run-1' });

  const bindGoalApi = (): GoalApi => {
    const run: PoCodemodeRun = {
      sessionId: execution.sessionId,
      caller: 'main',
      background: false,
      signal: new AbortController().signal,
      onDispose: () => undefined,
    };
    return namespace!.bind(run) as unknown as GoalApi;
  };

  return {
    root,
    server,
    bindGoalApi,
    command: async (args: string) => {
      await server.commands[0]!.execute(args, {
        client: execution.client,
        signal: new AbortController().signal,
      } as never);
    },
    close: async () => {
      detach();
      await server.dispose();
    },
  };
}

function makeMockActivity() {
  let registered: ReviewerRegistration | undefined;
  const dispose = vi.fn(() => {
    registered = undefined;
  });
  const openEscalation = vi.fn<PoReviewActivityService['openEscalation']>(async () => 'esc-1');
  const resolve = vi.fn<PoReviewActivityService['resolve']>(async () => undefined);
  const service: PoReviewActivityService = {
    register: vi.fn((reg: ReviewerRegistration) => {
      registered = reg;
      return { dispose };
    }),
    beginRound: vi.fn(),
    delivered: vi.fn(),
    released: vi.fn(),
    openEscalation,
    resolve,
    view: vi.fn(),
  };
  return {
    service,
    get registration() {
      return registered;
    },
    dispose,
    openEscalation,
    resolve,
  };
}

function makeReviewService(handler: () => Promise<ReviewResult>): PoReviewService {
  return {
    sessionId: 'review-session',
    matchRules: vi.fn(async (match) => ({
      status: 'loaded' as const,
      policyReadable: true,
      policyRevision: 'rev-1',
      rules: match.rules ? [...match.rules] : [],
    })),
    reviewGoal: vi.fn(handler),
  } as unknown as PoReviewService;
}

describe('po-goal review activity adapter (6.1 and 6.2)', () => {
  it('registers reviewer goal, reports checking/fixing/needs-you, opens one escalation with externalDecision on 2nd failure and resolves when approval is denied', async () => {
    const goal = createGoal('Finish adapter', undefined, {
      id: 'goal-review-1',
      criteria: [
        { id: 'c1', text: 'Adapter registered' },
        { id: 'c2', text: 'Tests pass' },
      ],
    });
    const fx = await createFixture(goal);
    try {
      const activity = makeMockActivity();
      // Bind after attach to verify scope.follow tolerates transient absence / reload.
      await fx.root.bind(PO_REVIEW_ACTIVITY_CONTRACT, activity.service);
      expect(activity.registration).toBeDefined();
      expect(activity.registration!.id).toBe('goal');
      expect(activity.registration!.label).toBe('Goal');
      expect(activity.registration!.escalateAfter).toBe(2);

      const statesSeen: string[] = [];
      const unsub = activity.registration!.subscribe(() => {
        const snap = activity.registration!.snapshot();
        if (!(snap instanceof Promise)) statesSeen.push(snap.state);
      });

      const approvalListeners = new Set<() => void>();
      let approvalState: PoApprovalDecisionStatus['state'] = 'pending';
      const submit = vi.fn<PoApprovalService['submit']>().mockResolvedValue({ id: 'approval-42' });
      const approvalService: PoApprovalService = {
        submit,
        registerExecutor: vi.fn(() => () => undefined),
        onChanged: (listener) => {
          approvalListeners.add(listener);
          return () => approvalListeners.delete(listener);
        },
        decisionStatus: vi.fn(async (id: string): Promise<PoApprovalDecisionStatus | undefined> =>
          id === 'approval-42'
            ? {
                approvalId: id,
                requirement: 'human',
                operation: { kind: 'codemode', name: 'goal.closePaused' },
                state: approvalState,
              }
            : undefined,
        ),
      };
      await fx.root.bind(PO_APPROVAL_CONTRACT, approvalService);

      let resolveReview!: (value: ReviewResult) => void;
      const reviewService = makeReviewService(
        () =>
          new Promise<ReviewResult>((resolve) => {
            resolveReview = resolve;
          }),
      );
      await fx.root.bind(PO_REVIEW_CONTRACT, reviewService);

      const api = fx.bindGoalApi();
      const current = await api.current();
      const claim = {
        id: current!.id,
        summary: 'Implemented adapter',
        evidence: 'Ran checks',
        criteria: [
          { id: 'c1', status: 'met', evidence: 'Registered' },
          { id: 'c2', status: 'met', evidence: 'Ran tests' },
        ],
      };

      // 1st failed completion
      const firstAttempt = api.complete(claim);
      await vi.waitFor(() => expect(resolveReview).toBeDefined());
      const whileChecking = await activity.registration!.snapshot();
      expect(whileChecking.state).toBe('checking');

      resolveReview({
        status: 'reviewed',
        policyReadable: true,
        policyRevision: 'rev-1',
        certainty: 6,
        references: ['exec-1'],
        findings: [
          {
            ruleId: 'goal.complete.evidence',
            severity: 'warn',
            phase: 'before',
            message: 'Missing proof for c2 [unmet:c2].',
          },
        ],
      });
      await firstAttempt;

      expect(submit).not.toHaveBeenCalled();
      expect(activity.openEscalation).not.toHaveBeenCalled();
      const afterFirst = await activity.registration!.snapshot();
      expect(afterFirst.state).toBe('fixing');
      expect(afterFirst.findings).toEqual([
        {
          fingerprint: 'goal-review-1:c2',
          severity: 'blocking',
          delivery: 'auto',
          title: 'Goal review failed (6/10, 1 unmet criterion)',
          evidence: {
            kind: 'score',
            score: 6,
            criteria: [
              { label: 'Adapter registered', met: true },
              { label: 'Tests pass', met: false },
            ],
          },
        },
      ]);

      // 2nd failed completion -> one approval + one escalation with externalDecision
      const secondAttempt = fx.bindGoalApi().complete(claim);
      await vi.waitFor(() => expect(reviewService.reviewGoal).toHaveBeenCalledTimes(2));
      resolveReview({
        status: 'reviewed',
        policyReadable: true,
        policyRevision: 'rev-1',
        certainty: 5,
        references: ['exec-2'],
        findings: [
          {
            ruleId: 'goal.complete.evidence',
            severity: 'warn',
            phase: 'before',
            message: 'Still missing proof [unmet:c2] [unmet:c1].',
          },
        ],
      });
      const secondResult = await secondAttempt;

      expect(secondResult.approvalId).toBe('approval-42');
      expect(submit).toHaveBeenCalledTimes(1);
      expect(activity.openEscalation).toHaveBeenCalledTimes(1);
      expect(activity.openEscalation).toHaveBeenCalledWith('goal', {
        fingerprints: ['goal-review-1:c1,c2'],
        why: 'Goal review failed twice',
        rounds: [1, 2],
        externalDecision: { kind: 'approval', id: 'approval-42' },
      });
      const afterSecond = await activity.registration!.snapshot();
      expect(afterSecond.state).toBe('needs-you');
      expect(statesSeen).toContain('checking');

      // Approval denied -> resolves escalation
      approvalState = 'denied';
      for (const listener of approvalListeners) listener();
      await vi.waitFor(() => expect(activity.resolve).toHaveBeenCalledWith('goal'));
      const afterDenied = await activity.registration!.snapshot();
      expect(afterDenied.state).toBe('clean');
      unsub();
    } finally {
      await fx.close();
    }
  });

  it('calls activity.resolve("goal") when the goal completes, is blocked, or is cleared', async () => {
    // 1. Completion resolves
    {
      const fx = await createFixture(createGoal('Complete me', undefined, { id: 'g-complete' }));
      try {
        const activity = makeMockActivity();
        await fx.root.bind(PO_REVIEW_ACTIVITY_CONTRACT, activity.service);
        await fx.root.bind(
          PO_REVIEW_CONTRACT,
          makeReviewService(async () => ({
            status: 'reviewed',
            policyReadable: true,
            policyRevision: 'rev-1',
            certainty: 9,
            references: ['exec-ok'],
            findings: [],
          })),
        );
        const api = fx.bindGoalApi();
        const cur = await api.current();
        await api.complete({ id: cur!.id, summary: 'Done', evidence: 'Verified [exec-ok]' });
        expect(activity.resolve).toHaveBeenCalledWith('goal');
        expect((await activity.registration!.snapshot()).state).toBe('clean');
      } finally {
        await fx.close();
      }
    }

    // 2. Block resolves
    {
      const fx = await createFixture(createGoal('Block me', undefined, { id: 'g-block' }));
      try {
        const activity = makeMockActivity();
        await fx.root.bind(PO_REVIEW_ACTIVITY_CONTRACT, activity.service);
        await fx.root.bind(
          PO_REVIEW_CONTRACT,
          makeReviewService(async () => ({
            status: 'reviewed',
            policyReadable: true,
            policyRevision: 'rev-1',
            certainty: 9,
            references: ['exec-403'],
            findings: [],
          })),
        );
        const api = fx.bindGoalApi();
        const cur = await api.current();
        await api.block({ id: cur!.id, reason: 'Need deploy access', evidence: 'HTTP 403 [exec-403]' });
        expect(activity.resolve).toHaveBeenCalledWith('goal');
      } finally {
        await fx.close();
      }
    }

    // 3. Clear resolves
    {
      const fx = await createFixture(createGoal('Clear me', undefined, { id: 'g-clear' }));
      try {
        const activity = makeMockActivity();
        await fx.root.bind(PO_REVIEW_ACTIVITY_CONTRACT, activity.service);
        await fx.command('clear');
        expect(activity.resolve).toHaveBeenCalledWith('goal');
      } finally {
        await fx.close();
      }
    }
  });
});
