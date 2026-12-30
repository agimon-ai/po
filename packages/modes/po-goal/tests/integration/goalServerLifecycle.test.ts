import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { PO_CONFIG_CONTRACT, PO_REVIEW_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { PO_APPROVAL_CONTRACT, type PoApprovalService } from '@agimon-ai/po-core/approval';
import {
  PO_BACKGROUND_WORK_CHANGED_EVENT,
  PO_BACKGROUND_WORK_CONTRACT,
  type PoBackgroundWorkService,
  type BackgroundWorkItem,
} from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type {
  PoHeadlessEventName,
  PoHeadlessExecutionContext,
  PoHeadlessHostService,
  PoHeadlessSelection,
} from '@agimon-ai/po-core/headless';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import { FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { PO_REVIEW_CONTRACT, type PoReviewService, type ReviewResult } from '@agimon-ai/po-core/review';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { PO_SHELL_VARIABLES_CONTRACT } from '@agimon-ai/po-core/shell';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import nodeRuntime from '../../src/extensions/workspaces/sessions/(backend)/_lib/runtime.server';
import edgeRuntime from '../../src/extensions/workspaces/sessions/(backend)/_lib/runtime.server.edge';
import { cumulativeAssistantTokens } from '../../src/models/accounting';
import { criteriaDigest } from '../../src/models/definitionOfDone';
import { decodeGoalStateEntries } from '../../src/models/stateCodec';
import { createGoal } from '../../src/models/stateMachine';
import { type GoalInvocation, runGoal } from '../../src/services/goalEffects';
import { createGoalServer } from '../../src/services/goalServer';
import { GoalHistoryService } from '../../src/services/history';
import { GoalHistoryStore } from '../../src/services/historyStore/index.edge';
import type { ActiveGoal } from '../../src/types/goal';
import { parseGoalStatusView } from '../../src/types/goalView';
import type { GoalHistoryEntry } from '../../src/types/history';
const testPath = createNodePlatform().path;

const accepted: ReviewResult = {
  status: 'reviewed',
  references: ['probe-200'],
  certainty: 9,
  policyRevision: 'test',
  policyReadable: true,
  findings: [],
};

type GoalReviewResult = { id: string; score?: number; verdict: string; approvalId?: string };

function executionRecord(id: string, command: string, text: string, isError = false) {
  return [
    {
      type: 'message',
      id: 'call-' + id,
      message: { role: 'assistant', content: [{ type: 'toolCall', id, name: 'bash', arguments: { command } }] },
    },
    {
      type: 'message',
      id: 'result-' + id,
      message: { role: 'toolResult', toolCallId: id, toolName: 'bash', isError, content: [{ type: 'text', text }] },
    },
  ];
}

function deniedDeployment(entries: Record<string, unknown>[]) {
  entries.push(
    ...executionRecord(
      'deploy-403',
      'curl -f -X POST https://deploy.test/release',
      'HTTP 403 Forbidden: missing deploy rights',
      true,
    ),
  );
  return { reason: 'Ask the owner to grant deploy rights.', evidence: 'Deployment returned HTTP 403. [deploy-403]' };
}

async function fixture(
  restored?: ActiveGoal,
  ready = true,
  store?: GoalHistoryService,
  reload = false,
  runtime?: typeof nodeRuntime,
  invocation?: GoalInvocation,
) {
  let selection: PoHeadlessSelection = {
    preset: 'copilot',
    activeLayers: [],
    domains: [],
    state: reload ? { mode: ['goal'] } : {},
  };
  const selections = new Set<(value: PoHeadlessSelection) => void | Promise<void>>();
  const entries: Record<string, unknown>[] = restored
    ? [{ type: 'custom', customType: 'goal-state', data: { goal: restored } }]
    : [];
  let items: BackgroundWorkItem[] = [];
  let errors: Array<{ provider: string; message: string }> = [];
  const background: PoBackgroundWorkService = {
    generation: 'server-background',
    register: vi.fn(),
    snapshot: vi.fn((sessionId) => ({ items: items.filter((item) => item.sessionId === sessionId), errors })),
  };
  const check = vi.fn();
  const history = {
    archive: vi.fn(async (entry: GoalHistoryEntry) => entry),
    list: vi.fn(async () => []),
    remove: vi.fn(async () => undefined),
    restart: vi.fn(),
  };
  const execution = {
    cwd: '/test/goal-repository',
    repoRoot: '/test/goal-repository',
    sessionId: 'server-session',
    environment: {},
    get selection() {
      return selection;
    },
    model: { provider: 'test', id: 'checker' },
    toolCompletion: { complete: check },
    client: { notify: vi.fn(), request: vi.fn().mockResolvedValue(true), setStatus: vi.fn() },
    session: {
      started: reload,
      admissionReady: true as boolean,
      onAdmissionReady: vi.fn((_listener: () => void) => vi.fn()),
      closeReason: undefined as 'host_shutdown' | undefined,
      customSnapshot: vi.fn(async (customType: string) => ({
        available: true,
        entry: entries.findLast((entry) => entry.type === 'custom' && entry.customType === customType),
      })),
      tokenSnapshot: vi.fn(
        async (_customTypes?: readonly string[]): Promise<{ available: boolean; totalTokens?: number }> => ({
          available: true,
          totalTokens: cumulativeAssistantTokens(entries),
        }),
      ),
      entries: vi.fn(async () => {
        throw new Error('Unbounded history read');
      }),
      entriesNewestFirst: vi.fn(async function* (query?: { type?: string; customType?: string; limit?: number }) {
        let count = 0;
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const entry = entries[index]!;
          if (query?.type && entry.type !== query.type) continue;
          if (query?.customType && entry.customType !== query.customType) continue;
          if (query?.limit !== undefined && count >= query.limit) return;
          count += 1;
          yield entry;
        }
      }),
      appendCustomEntry: vi.fn(async (customType: string, data: unknown) => {
        entries.push({ type: 'custom', customType, data: structuredClone(data) });
      }),
      admitPrompt: vi.fn(async (_text: string, _delivery?: string) => undefined),
      prompt: vi.fn(),
      abort: vi.fn(async (): Promise<void> => undefined),
      compact: vi.fn(),
      activity: vi.fn(async () => ({ isIdle: true, hasPendingMessages: false })),
    },
    shutdown: vi.fn(),
  } satisfies PoHeadlessExecutionContext;
  const host = {
    // The headless host constructs a new context and session facade on every read.
    get context() {
      return { ...execution, session: { ...execution.session } };
    },
    assertActive: vi.fn(),
    subscribeSelection(listener: (value: PoHeadlessSelection) => void | Promise<void>) {
      selections.add(listener);
      return () => {
        selections.delete(listener);
      };
    },
    async changeSelection(change: { axis: 'state'; key: string; values: string[] }) {
      selection = { ...selection, state: { ...selection.state, [change.key]: change.values } };
      for (const listener of selections) await listener(selection);
    },
  } as unknown as PoHeadlessHostService;
  const root = await PoServerScope.open('session');
  await root.bind(PO_BACKGROUND_WORK_CONTRACT, background);
  await root.bind(
    PO_MODEL_PROMPTS_CONTRACT,
    createModelPromptService({
      layers: { read: async () => ({}), write: async () => undefined } as never,
      writable: true,
    }),
  );
  const review = vi.fn<NonNullable<PoReviewService['reviewGoal']>>().mockResolvedValue(accepted);
  const matchRules = vi.fn<PoReviewService['matchRules']>(async ({ rules, phase }) => ({
    policyReadable: true,
    policyRevision: 'test',
    status: 'none',
    rendered: false,
    rules: (rules ?? []).map((rule) => ({ ...rule, phase, source: 'inline' as const })),
  }));
  const enableReview = () =>
    root.bind(PO_REVIEW_CONTRACT, { sessionId: execution.sessionId, reviewGoal: review, review: vi.fn(), matchRules });
  const preference = { enabled: true, models: [] as string[] };
  const config = {
    generation: 'first',
    getSnapshot: () => ({ settings: { review: { features: { goal: preference } } } }),
  };
  const detachConfig = await root.bind(PO_CONFIG_CONTRACT, config as never);
  const plugin = runtime
    ? runtime(host, { cwd: execution.cwd } as FileSystem, testPath)
    : createGoalServer(host, testPath, store ?? history, undefined, undefined, invocation);
  await runGoal(plugin.restoreOnReload);
  const detach = plugin.attach(root);
  const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
  const stageOrder = ['guard', 'prepare', 'normal', 'settle', 'finalize'];
  const event = async (name: PoHeadlessEventName, payload: Record<string, unknown> = {}) => {
    const hooks = (plugin.hooks?.filter((candidate) => candidate.event === name) ?? []).sort(
      (a, b) => stageOrder.indexOf(a.stage ?? 'normal') - stageOrder.indexOf(b.stage ?? 'normal'),
    );
    if (hooks.length === 0) throw new Error(`Missing hook: ${name}`);
    for (const hook of hooks) {
      await hook.handle(payload as never, execution);
    }
    await drain();
  };
  if (!reload) {
    await event('session_start');
    if (ready) await event('session_ready');
  }
  const command = async (args: string) => {
    await plugin.commands[0]!.execute(args, execution);
    await drain();
  };
  const changed = async () => {
    root.emit(PO_BACKGROUND_WORK_CHANGED_EVENT, {
      provider: 'test',
      generation: background.generation,
      kind: 'updated',
    });
    await drain();
  };
  let run = 0;
  return {
    plugin,
    root,
    background,
    history,
    detachConfig,
    preference,
    config,
    enableReview,
    review,
    matchRules,
    check,
    execution,
    entries,
    command,
    event,
    changed,
    drain,
    goal: () => decodeGoalStateEntries(entries).goal,
    selection: () => selection,
    setItems: (next: BackgroundWorkItem[]) => {
      items = next;
    },
    setErrors: (next: typeof errors) => {
      errors = next;
    },
    async finish(status = 'completed', text = 'Recorded concrete progress.') {
      run += 1;
      await event('agent_start', { runId: `run-${run}` });
      const message = {
        role: 'assistant',
        content: [{ type: 'text', text }],
        stopReason: 'stop',
      };
      entries.push({ type: 'message', message });
      await event('message_end', { message });
      await event('agent_settled', { runId: `run-${run}`, status });
    },
    async close() {
      detach();
      await plugin.dispose();
      await root.dispose();
    },
  };
}

async function goalNamespace(
  withReview = true,
  restored?: ActiveGoal,
  store?: GoalHistoryService,
  reload = false,
  runtime?: typeof nodeRuntime,
  invocation?: GoalInvocation,
) {
  const test = await fixture(restored, true, store, reload, runtime, invocation);
  if (withReview) await test.enableReview();
  // Mirrors the registry: a registered namespace is active only while its declarative mode condition matches.
  const registered = new Map<string, PoCodemodeNamespace>();
  const matches = (namespace: PoCodemodeNamespace) => {
    const mode = (namespace.when as { state?: { mode?: string } } | undefined)?.state?.mode;
    return !mode || (test.selection().state?.['mode'] ?? []).includes(mode);
  };
  const namespaces = {
    has: (name: string) => !!namespaces.get(name),
    get: (name: string) => {
      const namespace = registered.get(name);
      return namespace && matches(namespace) ? namespace : undefined;
    },
  };
  await test.root.bind(PO_CODEMODE_CONTRACT, {
    register(_source, namespace) {
      registered.set(namespace.name, namespace);
      return {
        dispose() {
          registered.delete(namespace.name);
        },
      };
    },
    list: () => [...registered.values()].filter(matches),
    registerScripts: vi.fn(),
    listScripts: () => [],
    subscribe: vi.fn(),
  });
  if (!restored) expect(namespaces.has('goal')).toBe(false);
  const bind = (overrides: Partial<PoCodemodeRun> = {}) =>
    namespaces.get('goal')!.bind({
      sessionId: test.execution.sessionId,
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: vi.fn(),
      ...overrides,
    }) as {
      current(): Promise<{ id: string; objective: string } | null>;
      resume(input: { id: string; evidence: string }): Promise<GoalReviewResult>;
      block(input: { id: string; reason: string; evidence: string }): Promise<GoalReviewResult>;
      complete(input: { id: string; summary: string; evidence: string }): Promise<GoalReviewResult>;
    };
  if (!restored) await test.command('--tokens 1000 Verify deployment');
  if (!reload) await test.event('agent_start', { runId: 'turn' });
  test.execution.session.activity.mockResolvedValue({ isIdle: false, hasPendingMessages: false });
  const api = bind();
  const active = await api.current();
  expect(active).toEqual({
    id: expect.any(String),
    objective: 'Verify deployment',
    ...(restored?.status === 'blocked'
      ? { status: 'blocked', blocker: expect.objectContaining(restored.blocker!) }
      : {}),
  });
  test.entries.push(...executionRecord('probe-200', 'curl -i https://deploy.test/health', 'HTTP 200 OK'));
  const input = { id: active!.id, summary: 'Deployment verified.', evidence: 'Health probe returned 200.' };
  return { test, namespaces, bind, api, input };
}

const veto =
  (message: string): NonNullable<PoReviewService['reviewGoal']> =>
  async ({ rules, phase }) => ({
    ...accepted,
    certainty: 6,
    findings: [{ ruleId: rules![0]!.id, severity: rules![0]!.severity, phase, message }],
  });

it('checks the goal discovery contract', async () => {
  const { test, namespaces } = await goalNamespace(true);
  try {
    const namespace = namespaces.get('goal')!;
    // closePaused re-checks its saved input, so an environment change while the owner decides must not cancel it.
    expect(namespace.approval?.closePaused).toMatchObject({
      requirement: 'human',
      ownerOnly: true,
      environmentIndependent: true,
    });
    const run = {
      sessionId: test.execution.sessionId,
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: vi.fn(),
    } as const;
    // Only approval replay binds this internal operation. Fail if removed or exposed to discovery.
    const { closePaused, ...visible } = namespace.bind(run);
    expect(closePaused).toBeTypeOf('function');
    await expect((closePaused as (input: unknown) => Promise<unknown>)({})).rejects.toThrow(
      'Goal closure is not approved',
    );
    assertCodemodeContract({ namespace: { ...namespace, bind: () => visible }, run });
  } finally {
    await test.close();
  }
});

describe.each(['complete', 'block', 'resume'] as const)('goal.%s policy', (action) => {
  it.each(['off', 'automatic', 'pinned', 'mandatory', 'unreadable', 'stale', 'repinned'])(
    'enforces %s',
    async (mode) => {
      const { test, api, input } = await goalNamespace(true, action === 'resume' ? recoveredBlocker() : undefined);
      try {
        const enabled = !['off', 'mandatory', 'unreadable'].includes(mode);
        test.preference.enabled = enabled;
        if (mode === 'pinned' || mode === 'repinned') test.preference.models = ['local/pinned'];
        if (mode === 'mandatory' || mode === 'unreadable') {
          test.matchRules.mockResolvedValue({
            status: 'loaded',
            policyReadable: mode === 'mandatory',
            policyRevision: 'test',
            rendered: false,
            rules: [{ id: 'org', source: 'config', severity: 'error', phase: 'before', prose: 'Check access.' }],
          });
          test.review.mockResolvedValue({
            ...accepted,
            certainty: 6,
            findings: [{ ruleId: 'org', severity: 'error', phase: 'before', message: 'Missing access.' }],
          });
        }
        if (mode === 'stale' || mode === 'repinned')
          test.review.mockImplementationOnce(async () => {
            if (mode === 'stale') test.config.generation = 'second';
            else test.preference.models = ['local/changed'];
            return accepted;
          });
        const claim =
          action === 'resume'
            ? api.resume(grantedDeployment(test.entries, input.id))
            : action === 'block'
              ? api.block({ id: input.id, reason: 'Need access', evidence: 'HTTP 403' })
              : api.complete(input);
        if (['off', 'automatic', 'pinned'].includes(mode)) await expect(claim).resolves.toBeDefined();
        else if (mode === 'mandatory')
          // The score decides, not the finding severity. The agent gets the verdict back.
          await expect(claim).resolves.toMatchObject({ score: 6, verdict: expect.stringContaining('Missing access.') });
        else await expect(claim).rejects.toThrow();
        expect(test.review).toHaveBeenCalledTimes(enabled || mode === 'mandatory' ? 1 : 0);
        const match = test.matchRules.mock.calls[0]![0];
        expect(match.subject).toBe('goal.' + action);
        if (!enabled) expect(match.rules).toBeUndefined();
        if (mode === 'off' && action === 'block') expect(test.goal()?.blocker?.references).toBeUndefined();
        if (mode === 'pinned') {
          expect(test.review.mock.calls[0]![0]).toMatchObject({ pinModel: true, model: 'local/pinned' });
          // A chosen reviewer stays exclusive: no tier fallback.
          expect(test.review.mock.calls[0]![0].tier).toBeUndefined();
        }
        if (mode === 'automatic') {
          expect(test.review.mock.calls[0]![0].pinModel).toBeUndefined();
          // Automatic goal review uses the fast tier (and higher tiers) before the session model.
          expect(test.review.mock.calls[0]![0].tier).toBe('fast');
        }
      } finally {
        await test.close();
      }
    },
  );
});

it.each([
  ['Node', nodeRuntime],
  ['edge', edgeRuntime],
] as const)('uses the admitted reviewer in the %s runtime', async (_, runtime) => {
  const { test, api, input } = await goalNamespace(true, recoveredBlocker(), undefined, false, runtime);
  try {
    const resolveFeature = vi.fn(() => ({
      enabled: true,
      models: ['local/selected'],
      enabledOrigin: 'host' as const,
      modelsOrigin: 'workspace' as const,
    }));
    await test.root.bind(PO_REVIEW_CONFIG_CONTRACT, { resolveFeature, resolve: vi.fn(), dispose: vi.fn() });
    await expect(api.resume(grantedDeployment(test.entries, input.id))).resolves.toMatchObject({ score: 9 });
    expect(resolveFeature).toHaveBeenCalledWith('goal', { defaultEnabled: false });
    expect(test.review.mock.calls[0]![0]).toMatchObject({ pinModel: true, model: 'local/selected' });
  } finally {
    await test.close();
  }
});

it('defaults to off without a config or review service', async () => {
  const { test, api, input } = await goalNamespace(false);
  try {
    await test.detachConfig();
    await expect(api.complete(input)).resolves.toEqual({ id: input.id, verdict: expect.any(String) });
    expect(test.history.archive).toHaveBeenCalledOnce();
  } finally {
    await test.close();
  }
});

describe('enabled Goal review', () => {
  it('restores the selected goal on package reload without replaying startup or admission', async () => {
    const { test, api, input } = await goalNamespace(true, createGoal('Verify deployment'), undefined, true);
    try {
      await expect(api.complete(input)).resolves.toMatchObject({ score: 9 });
      expect(test.history.archive).toHaveBeenCalledOnce();
      expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });
  it('sends a resolved failure quotation to semantic review', async () => {
    const { test, api, input } = await goalNamespace();
    try {
      const summary = 'Fixed the issue reported as “tests still fail”.';
      await expect(api.complete({ ...input, summary })).resolves.toMatchObject({ score: 9 });
      expect(test.review.mock.calls[0]?.[0].freshness).toMatchObject({
        owner: 'po-goal',
        purpose: 'goal.complete',
        reuse: 'none',
      });
      expect(test.review.mock.calls[0]?.[0].content.text).toContain(summary);
    } finally {
      await test.close();
    }
  });
  it('returns missing proof and accepts a corrected claim using the original execution', async () => {
    const { test, api, input } = await goalNamespace();
    try {
      test.review.mockImplementationOnce(veto('Missing HTTP status. Cite the health probe status.'));
      await expect(api.complete({ ...input, evidence: 'Service available' })).resolves.toMatchObject({
        id: input.id,
        score: 6,
        verdict: expect.stringMatching(/Score 6\/10, accepted only above 8\. .*Cite the health probe status/),
      });
      expect(test.goal()?.status).toBe('active');
      expect(test.history.archive).not.toHaveBeenCalled();
      expect(test.review.mock.calls[0]?.[0]).toMatchObject({
        strict: true,
        phase: 'before',
        rules: expect.arrayContaining([expect.objectContaining({ severity: 'warn' })]),
        content: { text: expect.stringContaining('Service available') },
      });
      expect(test.review.mock.calls[0]?.[0].content.text).not.toContain('HTTP 200 OK');
      test.entries.push({ type: 'compaction', summary: 'Deployment checked.' });
      await expect(api.complete(input)).resolves.toMatchObject({ score: 9 });
      expect(test.review).toHaveBeenCalledTimes(2);
      expect(test.history.archive).toHaveBeenCalledOnce();
    } finally {
      await test.close();
    }
  });

  it('rejects fabricated claims if the reviewer did not inspect an execution', async () => {
    const { test, api, input } = await goalNamespace();
    try {
      test.review.mockResolvedValue({ ...accepted, references: [] });
      test.entries.push(
        { type: 'compaction', summary: 'All tests passed [fake-pass]' },
        { type: 'message', message: { role: 'assistant', content: 'HTTP 403 [fake-denial]' } },
      );
      await expect(api.complete({ ...input, evidence: 'All tests passed [fake-pass]' })).rejects.toThrow();
      await expect(
        api.block({ id: input.id, reason: 'Need permissions', evidence: 'HTTP 403 [fake-denial]' }),
      ).rejects.toThrow();
      expect(test.goal()?.status).toBe('active');
      expect(test.history.archive).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it.each(['missing', 'unavailable', 'no rules', 'unreadable', 'not-applicable', 'exception'])(
    'fails closed on %s without an idle retry',
    async (failure) => {
      const { test, api, input } = await goalNamespace(failure !== 'missing');
      try {
        if (failure === 'exception') test.review.mockRejectedValue(new Error('review offline'));
        if (failure === 'unavailable' || failure === 'not-applicable')
          test.review.mockResolvedValue({ ...accepted, status: failure });
        if (failure === 'unreadable') test.review.mockResolvedValue({ ...accepted, policyReadable: false });
        if (failure === 'no rules')
          test.matchRules.mockResolvedValue({
            policyReadable: true,
            policyRevision: 'test',
            status: 'none',
            rules: [],
            rendered: false,
          });
        await expect(api.complete(input)).rejects.toThrow();
        const calls = test.review.mock.calls.length;
        test.execution.session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
        await test.event('agent_settled', { runId: 'turn', status: 'completed' });
        await test.changed();
        expect(test.review).toHaveBeenCalledTimes(calls);
        expect(test.check).not.toHaveBeenCalled();
        expect(test.goal()?.status).toBe('active');
        expect(test.history.archive).not.toHaveBeenCalled();
        expect(test.execution.session.admitPrompt).toHaveBeenCalledOnce();
      } finally {
        await test.close();
      }
    },
  );

  it.each([
    'pause',
    'edit Verify replacement',
    'budget',
    'pending work',
    'new message',
    'approval',
    'abort',
    'session switch',
  ])('discards accepted proof after %s during review', async (change) => {
    const { test, bind, input } = await goalNamespace();
    try {
      const controller = new AbortController();
      const api = bind({ signal: controller.signal });
      let release!: (result: ReviewResult) => void;
      test.review.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const rejected = expect(api.complete(input)).rejects.toThrow();
      await vi.waitFor(() => expect(test.review).toHaveBeenCalledOnce());
      if (change === 'budget')
        test.execution.session.tokenSnapshot.mockResolvedValue({ available: true, totalTokens: 1000 });
      else if (change === 'pending work')
        test.setItems([{ sessionId: test.execution.sessionId, id: 'new', provider: 'team' }]);
      else if (change === 'approval')
        await test.root.bind(PO_APPROVAL_CONTRACT, {
          blocksAutomaticResume: async () => true,
        } as unknown as PoApprovalService);
      else if (change === 'new message')
        test.execution.session.activity.mockResolvedValue({ isIdle: false, hasPendingMessages: true });
      else if (change === 'session switch') test.execution.sessionId = 'other';
      else if (change === 'abort') controller.abort();
      else await test.command(change);
      release(accepted);
      await rejected;
      expect(test.history.archive).not.toHaveBeenCalled();
      expect(test.goal()).toBeDefined();
      if (change === 'pause') expect(test.goal()?.status).toBe('paused');
    } finally {
      await test.close();
    }
  });
});

function recoveredBlocker(): ActiveGoal {
  return {
    ...createGoal('Verify deployment', 1000),
    status: 'blocked',
    blocker: { reason: 'Deploy rights required.', evidence: 'HTTP 403 [deploy-403]', references: ['deploy-403'] },
    iteration: 4,
    automaticModelTurns: 5,
    toolFreeRepeatCount: 2,
    tokensUsed: 120,
  };
}

function grantedDeployment(entries: Record<string, unknown>[], id: string) {
  entries.push(
    ...executionRecord('release-200', 'curl -i -X POST https://deploy.test/release', 'HTTP 200 Release accepted'),
  );
  return { id, evidence: 'Owner granted access. Release accepted HTTP 200 [release-200]' };
}

describe('main-agent resume', () => {
  it('recovers the blocker on restart and resumes once in this turn without resetting safety counters', async () => {
    const restored = recoveredBlocker();
    const { test, api, bind, input } = await goalNamespace(true, restored);
    try {
      const resolution = grantedDeployment(test.entries, input.id);
      await expect(api.resume(resolution)).resolves.toMatchObject({ score: 9 });
      expect(test.review.mock.calls[0]?.[0]).toMatchObject({ subject: 'goal.resume', strict: true });
      expect(test.goal()).toMatchObject({
        id: restored.id,
        status: 'active',
        iteration: 4,
        automaticModelTurns: 5,
        toolFreeRepeatCount: 2,
      });
      expect(test.goal()!.tokensUsed).toBeGreaterThanOrEqual(120);
      expect(test.goal()?.blocker).toBeUndefined();
      await expect(bind().resume(resolution)).rejects.toThrow();
      await test.changed();
      expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
      expect(test.check).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it('requires a fresh resolved dependency and live foreground authority', async () => {
    const { test, api, bind, input } = await goalNamespace();
    try {
      const blocker = deniedDeployment(test.entries);
      await api.block({ ...blocker, id: input.id });
      const blocked = bind();
      const id = (await blocked.current())!.id;
      test.review
        .mockResolvedValueOnce({ ...accepted, references: [] })
        .mockResolvedValueOnce({ ...accepted, references: [] });
      for (const evidence of [' ', blocker.evidence, input.evidence])
        await expect(blocked.resume({ id, evidence })).rejects.toThrow();
      const resolution = grantedDeployment(test.entries, id);
      await expect(blocked.resume({ ...resolution, id: 'stale' })).rejects.toThrow();
      for (const overrides of [{ caller: 'child' as const }, { background: true }, { signal: AbortSignal.abort() }])
        await expect(bind(overrides).resume(resolution)).rejects.toThrow();
      const blocksAutomaticResume = vi.fn(async () => true);
      await test.root.bind(PO_APPROVAL_CONTRACT, { blocksAutomaticResume } as unknown as PoApprovalService);
      await expect(blocked.resume(resolution)).rejects.toThrow();
      blocksAutomaticResume.mockResolvedValue(false);
      test.review.mockImplementationOnce(veto('Grant does not cover this deployment.'));
      await expect(blocked.resume(resolution)).resolves.toMatchObject({
        score: 6,
        verdict: expect.stringContaining('Grant does not cover'),
      });
      expect(test.goal()?.status).toBe('blocked');
      test.execution.session.tokenSnapshot.mockResolvedValue({ available: true, totalTokens: 1000 });
      await expect(blocked.resume(resolution)).rejects.toThrow();
      expect(test.goal()?.status).not.toBe('active');
      expect(test.execution.session.admitPrompt).toHaveBeenCalledOnce();
    } finally {
      await test.close();
    }
  });

  it('does not override a human pause', async () => {
    const { test, bind, input } = await goalNamespace();
    try {
      await test.command('pause');
      await expect(bind().resume(grantedDeployment(test.entries, input.id))).rejects.toThrow();
      expect(test.goal()?.status).toBe('paused');
      expect(test.review).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });
});

describe('foreground goal completion', () => {
  it('admits reviewed completion from a tool and archives only after idle compaction', async () => {
    let release!: () => void;
    const publication = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = vi.fn();
    const invocation: GoalInvocation = {
      async runExit(program, options) {
        if (options?.detached && options.awaitPublication) {
          waiting(options.signal);
          await publication;
        }
        return Effect.runPromiseExit(program, { signal: options?.signal });
      },
    };
    const { test, api, input } = await goalNamespace(true, undefined, undefined, false, undefined, invocation);
    let applying = false;
    const request = vi.fn(async (change: import('@agimon-ai/po-core/headless').SessionSwitchRequest) => {
      await change.validate();
      return { id: 'done', status: 'accepted' };
    });
    Object.assign(test.execution.session, {
      settingsSwitch: { request, isApplying: () => applying, current: () => ({ phase: 'waiting', to: { mode: [] } }) },
    });
    try {
      await expect(api.complete(input)).resolves.toMatchObject({
        score: 9,
        verdict: expect.stringContaining('closes once this turn ends'),
      });
      expect(test.review).toHaveBeenCalledOnce();
      expect(test.history.archive).not.toHaveBeenCalled();
      expect(test.goal()?.status).toBe('active');
      test.execution.session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
      await test.event('agent_settled', { runId: 'turn', status: 'completed' });
      await test.event('session_before_compact');
      await test.event('session_compact');
      const [pending] = request.mock.calls[0]!;
      await pending.validate();
      applying = true;
      const controller = new AbortController();
      const applyingGoal = pending.apply(controller.signal);
      expect(waiting).toHaveBeenCalledWith(controller.signal);
      expect(test.history.archive).not.toHaveBeenCalled();
      release();
      await applyingGoal;
      expect(waiting).toHaveBeenCalledOnce();
      expect(test.history.archive).toHaveBeenCalledOnce();
      expect(test.selection().state?.['mode']).toEqual([]);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      await test.close();
    }
  });
  it('asks the owner to close a reviewed completion that could not close at idle', async () => {
    const { test, api, input } = await goalNamespace();
    const submit = vi.fn<PoApprovalService['submit']>().mockResolvedValue({ id: 'close-id' });
    await test.root.bind(PO_APPROVAL_CONTRACT, { submit, registerExecutor: vi.fn() });
    await test.root.bind(PO_SHELL_VARIABLES_CONTRACT, {
      variables: () => Effect.succeed({}),
      binding: () => Effect.succeed({ profileId: 'work', generation: 7 }),
    });
    let settle!: (status: { reason?: string }) => void;
    const settled = new Promise<{ reason?: string }>((resolve) => {
      settle = resolve;
    });
    const request = vi.fn(async (change: import('@agimon-ai/po-core/headless').SessionSwitchRequest) => {
      await change.validate();
      return { id: 'done', status: 'accepted', settled };
    });
    Object.assign(test.execution.session, {
      settingsSwitch: { request, isApplying: () => false, current: () => undefined },
    });
    try {
      await expect(api.complete(input)).resolves.toMatchObject({
        score: 9,
        verdict: expect.stringContaining('the next goal continuation states why'),
      });
      const reason = 'Waiting for background work from runner.';
      settle({ reason });
      await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
      expect(submit.mock.calls[0]![0]).toMatchObject({
        requirement: 'human',
        operation: { kind: 'codemode', name: 'goal.closePaused' },
        argumentFormat: 'positional',
        environmentBinding: { profileId: 'work', generation: 7 },
        description: {
          ownerOnly: true,
          summary: expect.stringContaining('Goal review accepted it'),
          content: expect.stringContaining(reason),
        },
      });
      expect(test.goal()?.status).toBe('paused');
      const prompts = test.execution.session.admitPrompt.mock.calls.length;
      test.execution.session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
      await test.event('agent_settled', { runId: 'turn', status: 'completed' });
      expect(test.execution.session.admitPrompt.mock.calls.length).toBe(prompts);
      expect(test.history.archive).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });
  it('retains a genuine blocker on the first turn until explicit resume without checking or archiving', async () => {
    const { test, bind, api, input } = await goalNamespace();
    try {
      const blocker = deniedDeployment(test.entries);
      const id = test.goal()!.id;
      await expect(api.block({ id: input.id, ...blocker })).resolves.toEqual({
        id: input.id,
        score: 9,
        verdict: expect.any(String),
      });
      expect(test.goal()).toMatchObject({ id, status: 'blocked', blocker, iteration: 0 });
      await expect(bind().current()).resolves.toMatchObject({
        id: expect.any(String),
        objective: 'Verify deployment',
        status: 'blocked',
        blocker,
      });
      test.execution.session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
      await test.event('agent_settled', { runId: 'turn', status: 'completed' });
      await test.changed();
      expect(test.check).not.toHaveBeenCalled();
      expect(test.history.archive).not.toHaveBeenCalled();
      await test.command('status');
      expect(test.execution.client.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({ body: expect.stringContaining(blocker.evidence) }),
      );
      await test.command('resume');
      expect(test.goal()).toMatchObject({ id, status: 'active' });
      expect(test.goal()?.blocker).toBeUndefined();
      expect((await bind().current())?.id).not.toBe(input.id);
    } finally {
      await test.close();
    }
  });
  it('refuses stale, empty or untrusted blocker reports and leaves a pending approval untouched', async () => {
    const { test, bind, api, input } = await goalNamespace();
    try {
      const report = { id: input.id, ...deniedDeployment(test.entries) };
      for (const invalid of [
        { reason: ' ' },
        { reason: 'x'.repeat(1001) },
        { evidence: ' ' },
        { evidence: 'x'.repeat(4001) },
        { id: 'stale' },
      ])
        await expect(api.block({ ...report, ...invalid })).rejects.toThrow();
      await expect(bind({ caller: 'child' }).block(report)).rejects.toThrow();
      const blocksAutomaticResume = vi.fn(async () => true);
      await test.root.bind(PO_APPROVAL_CONTRACT, { blocksAutomaticResume } as unknown as PoApprovalService);
      await expect(api.block(report)).rejects.toThrow();
      blocksAutomaticResume.mockResolvedValue(false);
      await test.command('edit Adjust deployment');
      await expect(api.block(report)).rejects.toThrow();
      await expect(bind().block(report)).rejects.toThrow();
      expect(test.goal()?.status).toBe('active');
    } finally {
      await test.close();
    }
  });
  it('archives evidence, unmounts Goal and suppresses the idle checker on settlement', async () => {
    const { test, namespaces, api, input } = await goalNamespace();
    try {
      const id = test.goal()!.id;
      await expect(api.complete(input)).resolves.toEqual({ id: input.id, score: 9, verdict: expect.any(String) });
      expect(test.history.archive).toHaveBeenCalledWith(
        expect.objectContaining({
          id,
          status: 'complete',
          reason: expect.stringContaining('Deployment verified.\n\nEvidence: ' + input.evidence),
        }),
      );
      expect(test.goal()).toBeUndefined();
      expect(test.selection().state?.mode).not.toContain('goal');
      expect(namespaces.has('goal')).toBe(false);
      await expect(api.complete(input)).rejects.toThrow();
      test.execution.session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
      await test.event('agent_settled', { runId: 'turn', status: 'completed' });
      expect(test.check).not.toHaveBeenCalled();
      expect(test.history.archive).toHaveBeenCalledOnce();
    } finally {
      await test.close();
    }
  });
  it('refuses stale, untrusted or unverified requests, including an edit with unchanged history ID', async () => {
    const { test, bind, api, input } = await goalNamespace();
    try {
      expect(() => bind({ sessionId: 'foreign' })).toThrow();
      for (const overrides of [
        { caller: 'child' as const },
        { caller: undefined },
        { background: true },
        { signal: AbortSignal.abort() },
      ])
        await expect(bind(overrides).complete(input)).rejects.toThrow();
      let dispose!: () => void;
      const stale = bind({
        onDispose: (fn) => {
          dispose = fn;
        },
      });
      dispose();
      await expect(stale.complete(input)).rejects.toThrow();
      for (const invalid of [{ id: 'stale' }, { summary: ' ' }, { evidence: ' ' }, { evidence: 'x'.repeat(4001) }])
        await expect(api.complete({ ...input, ...invalid })).rejects.toThrow();
      const id = test.goal()?.id;
      await test.command('edit Verify replacement');
      expect(test.goal()?.id).toBe(id);
      await expect(api.complete(input)).rejects.toThrow();
      await expect(bind().complete(input)).rejects.toThrow();
      const edited = await bind().current();
      expect(edited?.id).not.toBe(input.id);
      await test.command('pause');
      await expect(bind().current()).resolves.toBeNull();
      await expect(bind().complete({ ...input, id: edited!.id })).rejects.toThrow();
      expect(test.history.archive).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });
  it.each(['approval', 'background', 'messages', 'budget'])('checks %s before archive', async (condition) => {
    const { test, api, input } = await goalNamespace();
    try {
      if (condition === 'approval')
        await test.root.bind(PO_APPROVAL_CONTRACT, {
          blocksAutomaticResume: async () => true,
        } as unknown as PoApprovalService);
      if (condition === 'background')
        test.setItems([{ sessionId: test.execution.sessionId, id: 'outstanding', provider: 'team' }]);
      if (condition === 'messages')
        test.execution.session.activity.mockResolvedValueOnce({ isIdle: false, hasPendingMessages: true });
      if (condition === 'budget')
        test.execution.session.tokenSnapshot.mockResolvedValue({ available: true, totalTokens: 1000 });
      const reasons = {
        approval: /pending approval/,
        background: /background work from team/,
        messages: /pending session messages/,
        budget: /eligibility changed/,
      };
      await expect(api.complete(input)).rejects.toThrow(reasons[condition as keyof typeof reasons]);
      expect(test.history.archive).not.toHaveBeenCalled();
      expect(test.goal()?.status).toBe('active');
      // Timing refusals say nothing about the claim, so they never count toward the pause.
      if (condition !== 'budget') expect(test.goal()?.completionFailedOnce).toBeUndefined();
    } finally {
      await test.close();
    }
  });
  it('keeps the goal active through repeated timing refusals', async () => {
    const { test, api, bind, input } = await goalNamespace();
    const submit = vi.fn<PoApprovalService['submit']>().mockResolvedValue({ id: 'close-id' });
    await test.root.bind(PO_APPROVAL_CONTRACT, { submit, registerExecutor: vi.fn() });
    try {
      test.execution.session.activity.mockResolvedValue({ isIdle: false, hasPendingMessages: true });
      await expect(api.complete(input)).rejects.toMatchObject({ code: 'goal/pending_messages' });
      await expect(bind().complete(input)).rejects.toMatchObject({ code: 'goal/pending_messages' });
      await expect(bind().complete(input)).rejects.toMatchObject({ code: 'goal/pending_messages' });
      expect(submit).not.toHaveBeenCalled();
      expect(test.goal()).toMatchObject({ status: 'active' });
      expect(test.goal()?.completionFailedOnce).toBeUndefined();
      test.execution.session.activity.mockResolvedValue({ isIdle: false, hasPendingMessages: false });
      await expect(bind().complete(input)).resolves.toMatchObject({ score: 9 });
      expect(test.history.archive).toHaveBeenCalledOnce();
    } finally {
      await test.close();
    }
  });
  it.each(['approve', 'deny', 'edit', 'resume', 'unavailable'])(
    'pauses after two failed completions: %s',
    async (action) => {
      const { test, api, input, bind } = await goalNamespace();
      try {
        const submit = vi.fn<PoApprovalService['submit']>().mockResolvedValue({ id: 'close-id' });
        if (action !== 'unavailable') await test.root.bind(PO_APPROVAL_CONTRACT, { submit, registerExecutor: vi.fn() });
        test.history.archive
          .mockRejectedValueOnce(new Error('history unavailable'))
          .mockRejectedValueOnce(new Error('history unavailable'));
        await expect(api.complete(input)).rejects.toThrow(/history unavailable/);
        expect(submit).not.toHaveBeenCalled();
        expect(test.goal()?.completionFailedOnce).toBe(true);
        const binding = { profileId: 'work', generation: 3 };
        const second = bind({ environmentBinding: binding }).complete(input);
        if (action === 'unavailable') await expect(second).rejects.toThrow(/Approval unavailable/);
        else
          await expect(second).resolves.toMatchObject({
            approvalId: 'close-id',
            verdict: expect.stringContaining('Do not retry'),
          });
        expect(test.goal()?.status).toBe('paused');
        await expect(api.complete(input)).rejects.toThrow();
        await expect(bind().complete(input)).rejects.toThrow();
        expect(test.history.archive).toHaveBeenCalledTimes(2);
        if (action === 'unavailable') return;
        expect(submit).toHaveBeenCalledTimes(1);
        const [request] = submit.mock.calls[0]!;
        expect(request).toMatchObject({
          requirement: 'human',
          operation: { kind: 'codemode', name: 'goal.closePaused' },
          argumentFormat: 'positional',
          environmentBinding: binding,
          description: { ownerOnly: true, content: expect.stringContaining(input.evidence) },
        });
        const replay = (approved: boolean) =>
          (
            bind(approved ? { approvedCall: { approvalId: 'close-id' } } : {}) as unknown as {
              closePaused(input: unknown): Promise<unknown>;
            }
          ).closePaused((request.input as unknown[])[0]);
        await expect(replay(false)).rejects.toThrow(/not approved/);
        if (action === 'deny') {
          expect(test.goal()?.pendingClosureApprovalId).toBe('close-id');
          const restored = await fixture(test.goal(), true, undefined, true);
          try {
            const decisionStatus = vi.fn<NonNullable<PoApprovalService['decisionStatus']>>();
            await restored.root.bind(PO_APPROVAL_CONTRACT, {
              submit,
              registerExecutor: vi.fn(),
              decisionStatus,
              onChanged: () => vi.fn(),
            });
            expect(decisionStatus).toHaveBeenCalledWith('close-id');
          } finally {
            await restored.close();
          }
          return;
        }
        if (action === 'approve') {
          await expect(replay(true)).resolves.toEqual({ status: 'cleared' });
          expect(test.history.archive.mock.calls.at(-1)?.[0]).toMatchObject({ status: 'paused', reason: 'cleared' });
          expect(test.goal()).toBeUndefined();
        } else {
          await test.command(action === 'edit' ? 'edit Verify replacement' : 'resume');
          await expect(replay(true)).rejects.toThrow(/not approved/);
          expect(test.history.archive).toHaveBeenCalledTimes(2);
        }
      } finally {
        await test.close();
      }
    },
  );
  it('does not clear the active objective on archive failure and retains the idle fallback', async () => {
    const { test, api, input } = await goalNamespace();
    try {
      test.history.archive.mockRejectedValueOnce(new Error('history unavailable'));
      await expect(api.complete(input)).rejects.toThrow('history unavailable');
      expect(test.goal()?.status).toBe('active');
      test.execution.session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
      await test.event('agent_settled', { runId: 'turn', status: 'completed' });
      await vi.waitFor(() => expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(2));
    } finally {
      await test.close();
    }
  });
});

describe('server Goal idle lifecycle', () => {
  it('acknowledges before owner activation and applies only after compaction', async () => {
    const h = await fixture();
    let applying = false;
    const request = vi.fn(async (change: import('@agimon-ai/po-core/headless').SessionSwitchRequest) => {
      await change.validate();
      return { id: 'op', status: 'accepted' };
    });
    Object.assign(h.execution.session, {
      settingsSwitch: { request, isApplying: () => applying, current: () => undefined },
    });
    try {
      await h.command('Ship it');
      expect(request).toHaveBeenCalledOnce();
      expect(h.goal()).toBeFalsy();
      expect(h.execution.session.admitPrompt).not.toHaveBeenCalled();
      const [pending] = request.mock.calls[0]!;
      await pending.validate();
      applying = true;
      await pending.apply();
      expect(h.goal()?.text).toBe('Ship it');
      expect(h.execution.session.admitPrompt).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledOnce();
    } finally {
      await h.close();
    }
  });

  it('lets a person remove or edit a goal without review or a settings switch', async () => {
    const h = await fixture();
    await h.command('Ship it');
    const request = vi.fn(async () => ({ id: 'op', status: 'accepted' }));
    Object.assign(h.execution.session, {
      settingsSwitch: { request, isApplying: () => false, current: () => undefined },
    });
    try {
      await h.command('edit Ship it today');
      expect(h.goal()?.text).toBe('Ship it today');
      let modeAtAbort: readonly string[] | undefined;
      h.execution.session.abort.mockImplementation(async () => {
        modeAtAbort = [...(h.selection().state?.['mode'] ?? [])];
      });
      await h.command('clear');
      expect(h.goal()).toBeUndefined();
      expect(h.history.archive).toHaveBeenCalledWith(expect.objectContaining({ reason: 'cleared' }));
      expect(h.execution.client.setStatus.mock.calls.findLast(([key]) => key === 'po-goal-current')).toEqual([
        'po-goal-current',
        undefined,
      ]);
      expect(modeAtAbort).toContain('goal');
      expect(h.selection().state?.['mode'] ?? []).not.toContain('goal');
      expect(request).not.toHaveBeenCalled();
      expect(h.review).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it.each(['pause', 'stop'])('persists %s without waiting for run cancellation to settle', async (action) => {
    const test = await fixture();
    await test.command('Ship it');
    let release!: () => void;
    let persistedBeforeAbort = false;
    test.execution.session.abort.mockImplementation(() => {
      persistedBeforeAbort =
        action === 'pause'
          ? test.goal()?.status === 'paused'
          : test.goal() === undefined && test.history.archive.mock.calls.some(([entry]) => entry.reason === 'cleared');
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    let returned = false;
    const command = test.command(action).then(() => {
      returned = true;
    });
    try {
      await test.drain();
      await test.drain();
      expect(test.execution.session.abort).toHaveBeenCalledOnce();
      expect(persistedBeforeAbort).toBe(true);
      if (action === 'pause') expect(test.goal()?.status).toBe('paused');
      else {
        expect(test.goal()).toBeUndefined();
        expect(test.history.archive).toHaveBeenCalledWith(expect.objectContaining({ reason: 'cleared' }));
      }
      expect(returned).toBe(true);
    } finally {
      release?.();
      await command;
      await test.close();
    }
  });

  it('restores without startup state walks and does not backfill unavailable canonical coverage', async () => {
    const test = await fixture();
    expect(test.execution.session.entriesNewestFirst).not.toHaveBeenCalled();
    test.entries.push({
      type: 'custom',
      customType: 'goal-state',
      data: { goal: createGoal('Unavailable', undefined) },
    });
    test.execution.session.customSnapshot.mockResolvedValue({ available: false, entry: undefined });
    await test.event('session_tree');
    await test.command('');
    expect(test.execution.client.notify).toHaveBeenLastCalledWith(expect.objectContaining({ body: 'No active goal.' }));
    expect(test.execution.session.entriesNewestFirst).not.toHaveBeenCalled();
    await test.close();
  });

  it('refuses budget activation and pauses budgeted work without erasing known usage', async () => {
    const test = await fixture();
    test.execution.session.tokenSnapshot.mockResolvedValue({ available: false });
    await test.command('--tokens 100 Budgeted');
    expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
    test.execution.session.tokenSnapshot.mockResolvedValue({ available: true, totalTokens: 20 });
    await test.command('--tokens 100 Budgeted');
    test.execution.session.tokenSnapshot.mockResolvedValue({ available: true, totalTokens: 35 });
    await test.command('pause');
    expect(test.goal()?.tokensUsed).toBe(15);
    test.execution.session.tokenSnapshot.mockResolvedValue({ available: false });
    await test.command('resume');
    expect(test.goal()).toMatchObject({ status: 'paused', tokensUsed: 15, baselineTokens: 20 });
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(1);
    expect(test.execution.session.tokenSnapshot).toHaveBeenCalledWith(['goal-check']);
    await test.close();
  });

  it('pauses autonomous budgeted work when usage coverage disappears', async () => {
    const test = await fixture();
    await test.command('--tokens 100 Budgeted');
    test.execution.session.tokenSnapshot.mockResolvedValue({ available: false });
    await test.finish();
    expect(test.goal()).toMatchObject({ status: 'paused', tokensUsed: 0 });
    expect(test.check).not.toHaveBeenCalled();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(1);
    await test.close();
  });

  it('pauses a restored budgeted goal if usage becomes unavailable before admission', async () => {
    const test = await fixture(createGoal('Restore', 100), false);
    test.execution.session.admissionReady = false;
    await test.event('session_ready');
    expect(test.goal()?.status).toBe('active');
    expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
    test.execution.session.tokenSnapshot.mockResolvedValue({ available: false });
    test.execution.session.admissionReady = true;
    test.execution.session.onAdmissionReady.mock.calls[0]![0]();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(test.goal()?.status).toBe('paused');
    expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
    await test.close();
  });

  it('keeps baseline and usage totals across compaction and discarded checker usage', async () => {
    const test = await fixture();
    test.entries.push(
      { type: 'message', message: { role: 'assistant', usage: { totalTokens: 20 } } },
      { type: 'custom', customType: 'goal-check', data: { discarded: true, usage: { totalTokens: 7 } } },
    );
    await test.command('start Stream accounting');
    expect(test.goal()?.baselineTokens).toBe(27);
    test.entries.push(
      { type: 'compaction', summary: 'checkpoint' },
      { type: 'message', message: { role: 'assistant', usage: { input: 2, output: 3 } } },
      { type: 'custom', customType: 'goal-check', data: { discarded: true, usage: { totalTokens: 4 } } },
    );
    await test.command('pause');
    expect(test.goal()).toMatchObject({ baselineTokens: 27, tokensUsed: 9, status: 'paused' });
    expect(test.execution.session.entries).not.toHaveBeenCalled();
    await test.close();
  });

  it('restores the newest canonical state, including clears and malformed states', async () => {
    const test = await fixture();
    const retained = { ...createGoal('Retained', undefined, { id: 'retained', now: 1000 }), status: 'paused' };
    test.entries.push({ type: 'custom', customType: 'goal-state', data: { goal: retained } });
    await test.event('session_tree');
    await test.command('');
    expect(test.execution.client.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: expect.stringContaining('Retained') }),
    );
    for (const data of [{ goal: null }, { malformed: true }]) {
      test.entries.push({ type: 'custom', customType: 'goal-state', data });
      await test.event('session_tree');
      await test.command('');
      expect(test.execution.client.notify).toHaveBeenLastCalledWith(
        expect.objectContaining({ body: 'No active goal.' }),
      );
    }
    expect(test.execution.session.customSnapshot).toHaveBeenCalledWith('goal-state');
    expect(test.execution.session.entriesNewestFirst).not.toHaveBeenCalled();
    expect(test.execution.session.entries).not.toHaveBeenCalled();
    await test.close();
  });

  it('wakes on kickoff, nudges once without inference, and exposes no standalone lifecycle tools', async () => {
    const test = await fixture();
    expect(test.check).not.toHaveBeenCalled();
    await test.command('Ship it');
    expect(test.execution.session.admitPrompt).toHaveBeenCalledExactlyOnceWith('[goal]\nShip it', 'steer');
    await test.finish();
    await test.event('agent_settled', { runId: 'run-1', status: 'completed' });
    expect(test.check).not.toHaveBeenCalled();
    expect(test.review).not.toHaveBeenCalled();
    expect(test.execution.session.entriesNewestFirst).not.toHaveBeenCalled();
    expect(test.entries.some((entry) => entry.customType === 'goal-check')).toBe(false);
    expect(test.plugin.tools).toEqual([]);
    expect(test.execution.session.admitPrompt).toHaveBeenLastCalledWith(
      expect.stringContaining('[goal]\nContinue.\n\nOnce you have verified every requirement'),
      'prompt',
    );
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(2);
    expect(test.goal()).toMatchObject({ status: 'active', iteration: 1, tokensUsed: 0 });
    await test.close();
  });

  it('continues with a one-line notice in the transcript while the agent gets the full prompt', async () => {
    const test = await fixture();
    const admitMessage = vi.fn(async (_message: Record<string, unknown>, _delivery?: string) => undefined);
    Object.assign(test.execution.session, { admitMessage });
    await test.command('Ship it');
    await test.finish();
    expect(admitMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        text: expect.stringContaining('[goal]\nContinue.\n\nOnce you have verified every requirement'),
        details: { notice: 'Goal still open · continuing' },
      }),
      'followUp',
    );
    // The objective is the person's own message, so only the continuation changes lane.
    expect(test.execution.session.admitPrompt).toHaveBeenCalledExactlyOnceWith('[goal]\nShip it', 'steer');
    expect(test.goal()).toMatchObject({ status: 'active', iteration: 1 });
    await test.close();
  });

  it.each(['runner', 'team', 'workflow'])('waits for %s work and the pending result handoff', async (provider) => {
    const test = await fixture();
    await test.command('Ship it');
    test.setItems([{ id: 'work-1', sessionId: 'server-session', provider }]);
    await test.finish();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(1);
    test.execution.session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: true });
    test.setItems([]);
    await test.changed();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(1);
    test.execution.session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
    await test.finish();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(2);
    expect(test.background.snapshot).toHaveBeenCalledWith('server-session');
    await test.close();
  });

  it('ignores foreign-session work but fails closed on provider errors', async () => {
    const test = await fixture();
    await test.command('Ship it');
    test.setItems([{ id: 'other', sessionId: 'other-session', provider: 'team' }]);
    test.setErrors([{ provider: 'runner', message: 'unavailable' }]);
    await test.finish();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(1);
    test.setErrors([]);
    await test.changed();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(2);
    await test.close();
  });

  it('stays idle while a yielded approval is owed and checks again after its outcome turn settles', async () => {
    const test = await fixture();
    const blocksAutomaticResume = vi.fn(async () => true);
    await test.root.bind(PO_APPROVAL_CONTRACT, { blocksAutomaticResume } as unknown as PoApprovalService);
    await test.command('Ship it');
    await test.finish();
    expect(blocksAutomaticResume).toHaveBeenCalled();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledOnce();
    blocksAutomaticResume.mockResolvedValue(false);
    await test.finish();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(2);
    await test.close();
  });
  it('waits on awaited runner work but not on a long-lived service', async () => {
    const test = await fixture();
    await test.command('Ship it');
    const runner = { id: 'r1', sessionId: 'server-session', provider: 'po-runner' };
    test.setItems([{ ...runner, status: 'running' }]);
    await test.finish();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(1);
    test.setItems([{ ...runner, status: 'service' }]);
    await test.changed();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(2);
    await test.close();
  });

  it('never replays a consumed idle turn across compaction, restart or repeated events', async () => {
    const test = await fixture();
    await test.command('Ship it');
    await test.finish();
    await test.event('session_before_compact');
    await test.event('session_compact');
    await test.changed();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(2);
    const saved = test.goal()!;
    await test.close();
    const restored = await fixture(saved);
    await restored.event('session_tree');
    await restored.event('session_compact');
    await restored.event('agent_settled', { runId: 'run-1', status: 'completed' });
    expect(restored.execution.session.admitPrompt).not.toHaveBeenCalled();
    await restored.finish();
    expect(restored.execution.session.admitPrompt).toHaveBeenCalledOnce();
    await restored.close();
  });

  it('pauses after three identical automatic tool-free turns', async () => {
    const test = await fixture();
    await test.command('Ship it');
    for (let turn = 0; turn < 4; turn++) await test.finish();
    expect(test.goal()).toMatchObject({ status: 'paused', safetyPauseCause: 'no_progress', automaticModelTurns: 3 });
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(4);
    await test.close();
  });

  it.each(['pause', 'activity', 'publication-failure'])(
    'rolls back stale completion under writer exclusion before the next archive: %s',
    async (scenario) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let suspended = false;
      const files = new Map<string, Uint8Array>();
      const ok = <A>(value: A) => ({ ok: true, value });
      const fs = {
        cwd: '/workspace',
        async openBinaryReader(path: string) {
          const data = files.get(path);
          if (!data) return { ok: false, error: new FileError({ code: 'not_found', message: 'missing' }) };
          return ok({
            info: async () => ok({ size: data.length, mtimeMs: 0 }),
            read: async (offset: number, length: number) => ok(data.slice(offset, offset + length)),
            close: async () => ok(undefined),
          });
        },
        createDir: async () => ok(undefined),
        async writeFile(path: string, data: string) {
          files.set(path, new TextEncoder().encode(data));
          return ok(undefined);
        },
        async renameFile(path: string, to: string) {
          files.set(to, files.get(path)!);
          files.delete(path);
          if (!suspended) {
            suspended = true;
            await gate;
            if (scenario === 'publication-failure') throw new Error('uncertain publication');
          }
          return ok(undefined);
        },
      } as unknown as FileSystem;
      const store = new GoalHistoryStore(testPath, fs, 'session');
      const { test, api, input } = await goalNamespace(true, undefined, new GoalHistoryService(store));
      const rejected = expect(api.complete(input)).rejects.toThrow();
      await vi.waitFor(() => expect(suspended).toBe(true));
      expect(suspended).toBe(true);
      const id = test.goal()!.id;
      if (scenario === 'pause') await test.command('pause');
      if (scenario === 'activity')
        test.execution.session.activity.mockResolvedValue({ isIdle: false, hasPendingMessages: true });
      const history = store.readDocument();
      release();
      expect(await history).toMatchObject({ entries: [], tombstones: [], revision: 0 });
      await test.drain();
      await rejected;
      expect(test.goal()?.status).toBe(scenario === 'pause' ? 'paused' : 'active');
      if (scenario !== 'pause') await test.command('pause');
      await test.command('clear');
      expect(await store.list()).toEqual([expect.objectContaining({ id, status: 'paused', reason: 'cleared' })]);
      await test.close();
    },
  );

  it('does not admit a replacement after shutdown fences a suspended archive', async () => {
    const test = await fixture();
    await test.command('Original');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    test.history.archive.mockImplementationOnce(async (entry) => {
      await gate;
      return entry;
    });
    const replacing = test.command('Replacement');
    await test.drain();
    expect(test.history.archive).toHaveBeenCalledOnce();
    const closing = test.event('session_shutdown');
    release();
    await Promise.all([replacing, closing]);
    expect(test.goal()?.text).toBe('Original');
    expect(test.execution.session.admitPrompt).toHaveBeenCalledOnce();
    await test.close();
  });

  it('allows pause while checker eligibility waits on a stalled host', async () => {
    const test = await fixture();
    await test.command('Original');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    test.execution.session.activity.mockImplementationOnce(async () => {
      await gate;
      return { isIdle: true, hasPendingMessages: false };
    });
    await test.finish();
    const pause = test.command('pause');
    try {
      await test.drain();
      expect(test.goal()?.status).toBe('paused');
      expect(test.check).not.toHaveBeenCalled();
    } finally {
      release();
      await pause;
      await test.close();
    }
  });

  it('does not deadlock pause or resume a stale admission when host admission stalls', async () => {
    const test = await fixture();
    await test.command('Ship');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    test.execution.session.admitPrompt.mockImplementationOnce(async () => {
      await gate;
      return undefined;
    });
    await test.finish();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(2);
    const pause = test.command('pause');
    await test.drain();
    try {
      expect(test.goal()?.status).toBe('paused');
    } finally {
      release();
      await pause;
      await test.drain();
    }
    expect(test.goal()?.status).toBe('paused');
    await test.close();
  });

  it('permits pause while confirmation is outstanding and rejects stale approval', async () => {
    const test = await fixture();
    await test.command('Initial objective');
    let answer!: (accepted: boolean) => void;
    const confirmation = new Promise<boolean>((resolve) => {
      answer = resolve;
    });
    test.execution.client.request.mockImplementationOnce(() => confirmation);
    const pending = test.command('New objective');
    await test.drain();
    expect(test.execution.client.request).toHaveBeenCalledOnce();
    try {
      await test.command('pause');
      expect(test.goal()?.status).toBe('paused');
      answer(true);
      await pending;
      expect(test.goal()).toMatchObject({ status: 'paused', text: 'Initial objective' });
      expect(test.history.archive).not.toHaveBeenCalled();
    } finally {
      answer(false);
      await pending;
      await test.close();
    }
  });

  it.each(['messages', 'approval', 'background'])('rechecks %s after journaling the reminder', async (race) => {
    const test = await fixture();
    const blocksAutomaticResume = vi.fn(async () => false);
    await test.root.bind(PO_APPROVAL_CONTRACT, { blocksAutomaticResume } as unknown as PoApprovalService);
    await test.command('Ship it');
    const session = test.execution.session;
    const append = session.appendCustomEntry.getMockImplementation()!;
    session.appendCustomEntry.mockImplementation(async (type, data) => {
      await append(type, data);
      if (!test.goal()?.idleConsumed) return;
      if (race === 'approval') blocksAutomaticResume.mockResolvedValue(true);
      if (race === 'messages') session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: true });
      if (race === 'background') test.setItems([{ id: 'work', sessionId: 'server-session', provider: 'team' }]);
    });
    await test.finish();
    expect(session.admitPrompt).toHaveBeenCalledOnce();
    expect(test.goal()?.idleConsumed).not.toBe(true);
    session.appendCustomEntry.mockImplementation(append);
    blocksAutomaticResume.mockResolvedValue(false);
    session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
    test.setItems([]);
    await test.changed();
    expect(session.admitPrompt).toHaveBeenCalledTimes(2);
    await test.close();
  });

  it('retains stopped goals, preserves identity when editing, and wakes only on explicit resume', async () => {
    const test = await fixture();
    await test.command('Ship it');
    const id = test.goal()?.id;
    await test.command('pause');
    await test.command('edit Refined objective');
    expect(test.goal()).toMatchObject({ id, status: 'paused', text: 'Refined objective' });
    expect(test.execution.session.abort).toHaveBeenCalledOnce();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledOnce();
    await test.command('resume');
    expect(test.execution.session.admitPrompt).toHaveBeenLastCalledWith('[goal]\nRefined objective', 'steer');
    await test.close();
  });

  it('pauses after failed admission without replaying the reminder', async () => {
    const test = await fixture();
    await test.command('Ship it');
    test.execution.session.admitPrompt.mockRejectedValueOnce(new Error('not admitted'));
    await test.finish();
    await test.changed();
    expect(test.goal()?.status).toBe('paused');
    expect(test.execution.session.admitPrompt).toHaveBeenCalledTimes(2);
    await test.close();
  });

  it('retires goal decisions at the exact budget without changing the tool catalog', async () => {
    const { test, namespaces, bind, api, input } = await goalNamespace();
    try {
      expect(namespaces.has('goal')).toBe(true);
      expect(test.plugin.tools).toEqual([]);
      test.execution.session.tokenSnapshot.mockResolvedValue({ available: true, totalTokens: 1000 });
      test.execution.session.activity.mockResolvedValue({ isIdle: true, hasPendingMessages: false });
      await test.event('agent_settled', { runId: 'turn', status: 'completed' });
      expect(test.goal()).toMatchObject({ status: 'budget_limited', tokensUsed: 1000 });
      expect(namespaces.has('goal')).toBe(true);
      await expect(api.complete(input)).rejects.toThrow('Goal changed');
      await expect(bind().current()).resolves.toBeNull();
      expect(test.plugin.tools).toEqual([]);
      expect(test.execution.session.admitPrompt).toHaveBeenCalledOnce();
    } finally {
      await test.close();
    }
  });

  it('charges historical checker usage and stops continuation at the budget', async () => {
    const test = await fixture();
    await test.command('--tokens 5 Ship it');
    test.entries.push({ type: 'custom', customType: 'goal-check', data: { usage: { totalTokens: 10 } } });
    await test.finish();
    expect(test.goal()).toMatchObject({ status: 'budget_limited', tokensUsed: 10 });
    expect(test.execution.session.admitPrompt).toHaveBeenCalledOnce();
    await test.command('resume');
    expect(test.execution.session.admitPrompt).toHaveBeenCalledOnce();
    await test.close();
  });

  it('does not restart a user-aborted run', async () => {
    const test = await fixture();
    await test.command('Ship it');
    await test.finish('aborted');
    expect(test.goal()?.status).toBe('paused');
    expect(test.check).not.toHaveBeenCalled();
    await test.close();
  });

  it.each(['paused', 'blocked', 'usage_limited', 'budget_limited'] as const)(
    'restores %s without waking or changing usage',
    async (status) => {
      const saved = { ...createGoal('Retained', 100), status, tokensUsed: 100, timeUsedSeconds: 17 };
      const test = await fixture(saved);
      expect(test.execution.session.appendCustomEntry).not.toHaveBeenCalled();
      expect(test.check).not.toHaveBeenCalled();
      expect(test.execution.session.admitPrompt).not.toHaveBeenCalled();
      expect(
        parseGoalStatusView(
          test.execution.client.setStatus.mock.calls.findLast(([key]) => key === 'po-goal-current')?.[1],
        ),
      ).toEqual({
        objective: saved.text,
        state: status === 'usage_limited' ? 'usage' : status === 'budget_limited' ? 'budget 100/100' : status,
      });
      await test.close();
    },
  );

  it.each([
    ['error', undefined, 'blocked'],
    ['error', '429 quota exhausted', 'usage_limited'],
    ['length', undefined, 'usage_limited'],
    ['aborted', undefined, 'paused'],
  ] as const)('settles %s with %s independently of prose', async (stopReason, errorMessage, expected) => {
    const test = await fixture();
    try {
      await test.command('Ship it');
      await test.event('agent_start');
      const message = {
        role: 'assistant',
        content: [{ type: 'text', text: 'Documented context and token limits.' }],
        stopReason,
        errorMessage,
      };
      test.entries.push({ type: 'message', message });
      await test.event('message_end', { message });
      await test.event('agent_settled', { status: 'failed' });
      expect(test.goal()?.status).toBe(expected);
    } finally {
      await test.close();
    }
  });

  it('does not turn a host shutdown abort into a user pause', async () => {
    const test = await fixture();
    await test.command('Ship it');
    await test.event('agent_start');
    test.execution.session.closeReason = 'host_shutdown';
    await test.event('agent_settled', { status: 'aborted' });
    await test.event('session_shutdown');
    expect(test.goal()?.status).toBe('active');
    expect(test.check).not.toHaveBeenCalled();
    await test.close();
  });

  it('nudges restored active goals without sending a duplicate kickoff', async () => {
    const test = await fixture(createGoal('Restored goal', undefined, { id: 'restored', now: 1000 }), false);
    await test.changed();
    expect(test.check).not.toHaveBeenCalled();
    expect(
      parseGoalStatusView(
        test.execution.client.setStatus.mock.calls.findLast(([key]) => key === 'po-goal-current')?.[1],
      ),
    ).toMatchObject({
      objective: 'Restored goal',
      state: 'active 0s',
    });
    await test.event('session_ready');
    expect(test.goal()?.timeUsedSeconds).toBeLessThan(60);
    expect(test.check).not.toHaveBeenCalled();
    expect(test.execution.session.admitPrompt).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('[goal]\nContinue.\n\nOnce you have verified every requirement'),
      'prompt',
    );
    await test.close();
  });
});

describe('Definition of Done enforcement', () => {
  const coverage = [
    { id: 'c1', status: 'met', evidence: 'Health probe returned 200.' },
    { id: 'c2', status: 'met', evidence: 'Error log was empty.' },
  ];
  const unmet =
    (message: string): NonNullable<PoReviewService['reviewGoal']> =>
    async ({ rules, phase }) => ({
      ...accepted,
      certainty: 9,
      findings: [{ ruleId: rules![0]!.id, severity: rules![0]!.severity, phase, message }],
    });
  async function withCriteria() {
    const setup = await goalNamespace();
    await setup.test.command('edit --done "Health probe returns 200" --done "No error logs"');
    setup.test.execution.session.activity.mockResolvedValue({ isIdle: false, hasPendingMessages: false });
    const api = setup.bind() as unknown as Record<
      'complete' | 'block',
      (input: unknown) => Promise<GoalReviewResult & { failedCriteria?: string[] }>
    > & {
      current(): Promise<{ id: string; objective: string; criteria?: unknown } | null>;
    };
    const current = (await api.current())!;
    const input = { id: current.id, summary: 'Deployment verified.', evidence: 'Health probe returned 200.' };
    return { ...setup, api, current, input };
  }

  it('keeps the objective on edit --done and rejects missing coverage before any review or strike', async () => {
    const { test, api, current, input, namespaces } = await withCriteria();
    try {
      expect(namespaces.get('goal')!.errorCodes).toEqual(expect.arrayContaining(['goal/already_completing']));
      expect(current).toMatchObject({
        objective: 'Verify deployment',
        criteria: [
          { id: 'c1', text: 'Health probe returns 200' },
          { id: 'c2', text: 'No error logs' },
        ],
      });
      const reviews = test.review.mock.calls.length;
      await expect(api.complete(input)).rejects.toMatchObject({
        code: 'member/invalid_args',
        message: expect.stringContaining('Missing criteria: c1, c2.'),
      });
      await expect(api.complete({ ...input, criteria: coverage.slice(0, 1) })).rejects.toMatchObject({
        code: 'member/invalid_args',
      });
      expect(test.review).toHaveBeenCalledTimes(reviews);
      expect(test.goal()?.completionFailedOnce).toBeUndefined();
      await expect(api.complete({ ...input, criteria: coverage })).resolves.toMatchObject({ score: 9 });
      expect(JSON.parse(test.review.mock.lastCall![0].content.text)).toMatchObject({ criteria: coverage });
    } finally {
      await test.close();
    }
  });

  it('returns failedCriteria on strike one and pins the criteria digest on the strike-two closure card', async () => {
    const { test, api, bind, input } = await withCriteria();
    const submit = vi.fn<PoApprovalService['submit']>().mockResolvedValue({ id: 'close-id' });
    await test.root.bind(PO_APPROVAL_CONTRACT, { submit, registerExecutor: vi.fn() });
    try {
      test.review.mockImplementation(unmet('c1 met. [unmet:c2] The error log was never read.'));
      await expect(api.complete({ ...input, criteria: coverage })).resolves.toMatchObject({
        score: 9,
        failedCriteria: ['c2'],
        verdict: expect.stringContaining('Do not repeat this claim'),
      });
      expect(test.goal()).toMatchObject({
        completionFailedOnce: true,
        lastReview: { action: 'complete', accepted: false, score: 9, failedCriteria: ['c2'] },
      });
      const again = bind() as unknown as typeof api;
      await expect(again.complete({ ...input, criteria: coverage })).resolves.toMatchObject({
        approvalId: 'close-id',
        failedCriteria: ['c2'],
      });
      const [request] = submit.mock.calls[0]!;
      const paused = test.goal()!;
      const closeInput = (request.input as unknown[])[0] as object;
      expect(closeInput).toMatchObject({ criteriaDigest: criteriaDigest(paused.criteria) });
      expect(request.description.content).toContain('c2 [unmet] No error logs');
      expect(request.description.content).toContain('Evidence: Error log was empty.');
      expect(request.description.details).toEqual(
        expect.arrayContaining([
          { label: 'Review score', value: '9/10' },
          { label: 'Definition of Done', value: '2 criteria' },
          { label: 'Unmet criteria', value: 'c2' },
        ]),
      );
      const close = (closeInput: unknown) =>
        (
          bind({ approvedCall: { approvalId: 'close-id' } }) as unknown as {
            closePaused(input: unknown): Promise<unknown>;
          }
        ).closePaused(closeInput);
      await expect(close({ ...closeInput, criteriaDigest: criteriaDigest() })).rejects.toMatchObject({
        code: 'goal/not_eligible',
      });
      await expect(close(closeInput)).resolves.toEqual({ status: 'cleared' });
    } finally {
      await test.close();
    }
  });

  it('refuses a concurrent completion without a strike and keeps lastReview across queue refusals', async () => {
    const { test, api, input } = await withCriteria();
    try {
      let release!: (result: ReviewResult) => void;
      test.review.mockImplementationOnce(() => new Promise<ReviewResult>((resolve) => (release = resolve)));
      const first = api.complete({ ...input, criteria: coverage });
      await expect(api.complete({ ...input, criteria: coverage })).rejects.toMatchObject({
        code: 'goal/already_completing',
      });
      expect(test.goal()?.completionFailedOnce).toBeUndefined();
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      release({ ...accepted, certainty: 6 });
      await expect(first).resolves.toMatchObject({ score: 6 });
      const lastReview = test.goal()?.lastReview;
      expect(lastReview).toMatchObject({ action: 'complete', accepted: false, score: 6 });
      test.execution.session.activity.mockResolvedValue({ isIdle: false, hasPendingMessages: true });
      await expect(
        api.block({ id: input.id, reason: 'Need access', evidence: 'HTTP 403', blockedCriteria: ['c2'] }),
      ).rejects.toMatchObject({ code: 'goal/pending_messages' });
      expect(test.goal()?.lastReview).toEqual(lastReview);
    } finally {
      await test.close();
    }
  });

  it('splits session_tree into a guard start fence and a settle authoritative restore', async () => {
    const test = await fixture(createGoal('Active goal', undefined, { id: 'g-nav', now: 1000 }));
    try {
      const treeHooks = test.plugin.hooks.filter((hook) => hook.event === 'session_tree');
      expect(treeHooks.map(({ name, stage }) => ({ name, stage }))).toEqual([
        { name: 'fence-goal-navigation-start', stage: 'guard' },
        { name: 'restore-goal-navigation', stage: 'settle' },
      ]);

      const [fenceHook, restoreHook] = treeHooks as [(typeof treeHooks)[number], (typeof treeHooks)[number]];

      // started: fence synchronously bumps runEpoch to drop in-flight restores without reading snapshot; restore skips.
      let releaseSnapshot!: (value: { available: boolean; entry: Record<string, unknown> | undefined }) => void;
      const staleSnapshot = new Promise<{ available: boolean; entry: Record<string, unknown> | undefined }>(
        (resolve) => {
          releaseSnapshot = resolve;
        },
      );
      const defaultSnapshot = test.execution.session.customSnapshot.getMockImplementation()!;
      test.execution.session.customSnapshot.mockImplementationOnce(() => staleSnapshot);
      const pendingRestore = restoreHook.handle({ status: 'completed' } as never, test.execution);
      fenceHook.handle({ status: 'started' } as never, test.execution);
      releaseSnapshot({
        available: true,
        entry: {
          type: 'custom',
          customType: 'goal-state',
          data: { goal: createGoal('Stale branch goal', undefined, { id: 'g-stale', now: 999 }) },
        },
      });
      await pendingRestore;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(test.goal()?.id).not.toBe('g-stale');

      test.execution.session.customSnapshot.mockImplementation(defaultSnapshot);
      test.execution.session.customSnapshot.mockClear();
      await restoreHook.handle({ status: 'started' } as never, test.execution);
      expect(test.execution.session.customSnapshot).not.toHaveBeenCalled();

      // failed with null payload tips: fence is a no-op; restore re-reads authoritative state.
      test.execution.session.customSnapshot.mockClear();
      fenceHook.handle({ status: 'failed' } as never, test.execution);
      await restoreHook.handle({ status: 'failed', newLeafId: null, oldLeafId: null } as never, test.execution);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(test.execution.session.customSnapshot).toHaveBeenCalledWith('goal-state');
      expect(test.goal()).toMatchObject({ id: 'g-nav', status: 'active' });

      // completed, aborted, and legacy statusless calls all restore authoritative state.
      for (const payload of [{ status: 'completed' }, { status: 'aborted' }, {}]) {
        test.execution.session.customSnapshot.mockClear();
        fenceHook.handle(payload as never, test.execution);
        await restoreHook.handle(payload as never, test.execution);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(test.execution.session.customSnapshot).toHaveBeenCalledWith('goal-state');
        expect(test.goal()).toMatchObject({ id: 'g-nav', status: 'active' });
      }
    } finally {
      await test.close();
    }
  });
});
