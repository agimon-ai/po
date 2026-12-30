import path from 'node:path';

import type {
  PoReviewActivityService,
  ReviewMatchResult,
  ReviewRequest,
  ReviewResult,
} from '@agimon-ai/po-core/review';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { it, expect, vi } from 'vitest';

import { createDesignNamespace } from '../../src/services/designNamespace';
import type { DesignOperations } from '../../src/services/designOperations/type';
import { createStoryReview } from '../../src/services/storyReview';
import type { StoryReview, StoryPolicy } from '../../src/services/storyReview/type';
import type { StoryReviewContext } from '../../src/services/storyReviewContext/type';
import { createStoryReviewLimiter } from '../../src/services/storyReviewLimiter';
import { createStoryReviewRubric } from '../../src/services/storyReviewRubric';
import { createStoryReviewState } from '../../src/services/storyReviewState';
import { fixture } from './storyReviewFixture';

const base = { rubric: [], rubricMode: 'extend' as const };
const matched: ReviewMatchResult = {
  status: 'loaded',
  policyReadable: true,
  policyRevision: 'one',
  rendered: false,
  rules: ['story.layout-overlap-clipping', 'story.interaction-state-integrity'].map((id) => ({
    id,
    severity: 'warn',
    phase: 'after',
    source: 'config',
    prose: 'Check ' + id,
  })),
};
it('resolves matched rules, subsystem replacements and provider withdrawal deterministically', () => {
  const registry = createStoryReviewRubric();
  const resolve = (input: Pick<StoryReviewContext, 'rubric' | 'rubricMode'>) => registry.resolve(input, matched);
  const defaults = resolve(base);
  expect(defaults.rubricVersion).toBe('story-lint@1');
  expect(defaults.rules).toHaveLength(2);
  const replacement = { rubric: [{ id: 'story.brand', rule: 'Brand' }], rubricMode: 'replace' as const };
  const before = resolve(replacement);
  expect(before.rules).toHaveLength(1);
  const provider = registry.register({
    id: 'theme',
    version: '1',
    priority: 1,
    mode: 'extend',
    rules: [{ id: 'story.brand', rule: 'Override' }],
  });
  expect(resolve(replacement).rules[0]?.effectiveRuleDigest).not.toBe(before.rules[0]?.effectiveRuleDigest);
  provider.dispose();
  expect(resolve(replacement)).toEqual(before);
  expect(() => resolve({ ...base, rubric: [{ id: 'a', rule: 'x'.repeat(4001) }] })).toThrow();
  expect(() =>
    resolve({ ...base, rubric: Array.from({ length: 15 }, (_, i) => ({ id: String(i), rule: 'x' })) }),
  ).toThrow();
});
async function runtime(shared = false) {
  const {
    files,
    root,
    png,
    review: { provenance: saved },
  } = await fixture();
  const componentPath = 'src/View.tsx';
  const provenance = {
    ...saved,
    componentPath,
    fileDigests: { ...saved.fileDigests, [componentPath]: 'a'.repeat(64) },
  } as const;
  const state = createStoryReviewState<StoryReview>({ fs: files, path, sessionId: 'session', piAgentDirectory: root });
  const policy: StoryPolicy = { status: 'ready', automatic: true, models: ['vision/one', 'vision/two'] };
  const context = {
    ...base,
    componentPath,
    fileDigests: provenance.fileDigests,
    storyPath: provenance.storyPath,
    storyExport: 'Main',
    renderHostPath: '.',
    checkoutRoot: root,
    mockup: false,
    themeVerification: 'verified',
    guidelines: [],
  } as unknown as StoryReviewContext;
  const review = vi.fn(async (request: ReviewRequest, _signal: AbortSignal): Promise<ReviewResult> => {
    const attempt = { model: 'vision/one', turn: 1, state: 'dispatched' as const };
    await request.beforeAttempt!(attempt);
    await request.onAttemptLifecycle!(attempt);
    await request.onAttemptLifecycle!({ ...attempt, state: 'completed' });
    return {
      status: 'reviewed',
      findings: [
        {
          ruleId: 'story.layout-overlap-clipping',
          frameId: 'rest',
          message: 'overflow',
          severity: 'warn',
          phase: 'after',
        },
      ],
      evaluations: [
        { ruleId: 'story.layout-overlap-clipping', frameId: 'rest', interactionState: 'rest', outcome: 'fail' },
      ],
    };
  });
  const activity: PoReviewActivityService = {
    register: vi.fn(() => ({ dispose: vi.fn() })),
    beginRound: vi.fn(async (_reviewerId, fingerprints) => ({
      roundId: 'hold',
      deliver: [...fingerprints],
      escalate: [],
      capped: false,
    })),
    delivered: vi.fn(async () => {}),
    released: vi.fn(async () => {}),
    openEscalation: vi.fn(async () => 'esc'),
    resolve: vi.fn(async () => {}),
    view: vi.fn(async () => ({
      sessionId: 'session',
      reviewers: [],
      escalations: [],
      accepted: [],
      totals: { handled: 0, suggestions: 0, needsYou: 0 },
      updatedAt: 0,
    })),
  };
  const admit = vi.fn(async () => {});
  const limiter = createStoryReviewLimiter();
  const signal = new AbortController().signal;
  const measure = vi.fn();
  const matchRules = vi.fn(async () => matched);
  const open = () =>
    createStoryReview({
      measure,
      root,
      state,
      signal,
      sessionId: 'session',
      limiter: () => limiter,
      reviewer: () => ({
        freshness: shared ? { prepare: vi.fn(), commit: vi.fn(), release: vi.fn(), inspect: vi.fn() } : undefined,
        review,
        sessionId: 'session',
        matchRules,
      }),
      activity: () => activity,
      policy: async () => policy,
      readFrame: async () => png,
      context: async () => context,
      rubric: createStoryReviewRubric(),
      changed: vi.fn(),
      admit,
    });
  const engine = open();
  async function automatic(id: string) {
    await engine.record(id, provenance);
    return engine.enqueue(id, root, true);
  }
  return {
    open,
    png,
    automatic,
    matchRules,
    measure,
    policy,
    context,
    limiter,
    engine,
    root,
    provenance,
    state,
    review,
    activity,
    admit,
    files,
    signal,
  };
}
it('joins concurrent artifacts, retains each verdict, and reuses results across calls without rendering', async () => {
  const { engine, root, provenance, state, review, files, signal } = await runtime();
  await Promise.all(['a', 'b', 'c'].map((id) => engine.record(id, provenance)));
  await Promise.all(['a', 'b', 'c'].map((id) => engine.enqueue(id, root)));
  await engine.flush();
  expect(review).toHaveBeenCalledTimes(1);
  expect(engine.listActiveWork()).toEqual([]);
  expect(review.mock.calls[0]?.[0]).toMatchObject({
    tools: 'none',
    pinModels: true,
    findingFormat: 'story-annotated',
    ruleScope: 'inline-only',
    models: ['vision/one', 'vision/two'],
  });
  const rows = await state.list();
  expect(rows).toHaveLength(3);
  for (const row of rows) expect(row).toMatchObject({ status: 'completed', humanApproval: 'not-granted' });
  const renderer = { call: vi.fn(), restart: vi.fn() };
  const namespace = createDesignNamespace(renderer, {
    sessionId: 'session',
    workspaceRoot: root,
    cwd: root,
    operations: {} as DesignOperations,
    fs: files,
    path,
    reviews: engine,
    reviewEnabled: () => true,
  });
  const members = namespace.bind({ sessionId: 'session', signal, onDispose: vi.fn() }) as Record<
    string,
    (input: unknown) => Promise<unknown>
  >;
  expect(await members.review!({ artifactId: 'a' })).toMatchObject({ status: 'completed' });
  expect(renderer.call).not.toHaveBeenCalled();
  await expect(engine.enqueue('a', '/other')).rejects.toThrow('checkout');
  await engine.record('d', { ...provenance, capturePolicy: 'safe-auto' });
  await engine.enqueue('d', root);
  await engine.flush();
  expect(review).toHaveBeenCalledTimes(2);
});
it('cancels waiting jobs on revocation and does not call a provider after drift', async () => {
  const { engine, limiter, signal, policy, automatic, review } = await runtime();
  const slots = await Promise.all([limiter.acquire('session', signal), limiter.acquire('session', signal)]);
  await automatic('a');
  expect(engine.listActiveWork()).toHaveLength(1);
  policy.status = 'needs-confirmation';
  await engine.flush();
  slots.forEach((release) => release());
  expect(engine.listActiveWork()).toEqual([]);
  await automatic('b');
  await engine.flush();
  expect(review).not.toHaveBeenCalled();
});
it('holds mockups, checks live authorization before delivery, releases failed admission and commits once', async () => {
  const { engine, policy, automatic, context, activity, admit } = await runtime();
  await automatic('a');
  Object.assign(context, { mockup: true });
  await engine.settled();
  expect(admit).not.toHaveBeenCalled();
  Object.assign(context, { mockup: false });
  policy.status = 'disabled';
  await expect(engine.settled()).rejects.toThrow('authorization');
  expect(activity.beginRound).not.toHaveBeenCalled();
  policy.status = 'ready';
  admit.mockRejectedValueOnce(new Error('denied'));
  await expect(engine.settled()).rejects.toThrow('denied');
  expect(activity.released).toHaveBeenCalledWith('hold');
  await engine.settled();
  await engine.settled();
  expect(activity.delivered).toHaveBeenCalledOnce();
  expect(admit.mock.calls[1]).toEqual(admit.mock.calls[0]);
});

it('interrupts in-flight provider work when persisted authorization is revoked', async () => {
  const { engine, policy, review, automatic, state } = await runtime();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  review.mockImplementationOnce(
    async (_request, signal) =>
      new Promise<ReviewResult>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        entered();
      }),
  );
  await automatic('inflight');
  await started;
  policy.status = 'needs-confirmation';
  await engine.flush();
  expect(review.mock.calls[0]?.[1].aborted).toBe(true);
  expect((await state.list())[0]?.status).not.toBe('completed');
  expect(engine.listActiveWork()).toEqual([]);
});

it('joins the exact forced job even with older completed siblings and repeated requests', async () => {
  const { engine, root, limiter, signal, review, provenance, state, measure } = await runtime();
  for (const id of ['old', 'owner', 'prior']) {
    await engine.record(id, provenance);
    await engine.enqueue(id, root);
    await engine.flush();
  }
  const slots = await Promise.all([limiter.acquire('session', signal), limiter.acquire('session', signal)]);
  const original = review.getMockImplementation()!;
  review.mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    return {
      ...result,
      findings: [],
      evaluations: [
        { ruleId: 'story.layout-overlap-clipping', frameId: 'rest', interactionState: 'rest', outcome: 'pass' },
      ],
    };
  });
  measure.mockClear();
  await engine.enqueue('owner', root, false, true);
  await engine.record('new', provenance);
  await engine.enqueue('new', root);
  for (const id of ['owner', 'prior', 'prior'])
    expect(await engine.enqueue(id, root, false, true)).toMatchObject({ status: 'queued' });
  slots.forEach((release) => release());
  await engine.flush();
  expect(review).toHaveBeenCalledTimes(2);
  expect(measure.mock.calls.filter(([name]) => name === 'dedupe_hit_count')).toHaveLength(4);
  expect(measure).not.toHaveBeenCalledWith('duplicate_billable_calls_per_digest');
  await engine.enqueue('new', root);
  for (const row of await state.list()) {
    expect(row.status).toBe('completed');
    expect(row.evaluations[0]?.outcome).toBe(row.artifactId === 'old' ? 'fail' : 'pass');
  }
});

it('counts duplicate dispatch slots without reporting digest, model, or artifact identifiers', async () => {
  const { engine, review, automatic, measure } = await runtime();
  const original = review.getMockImplementation()!;
  review.mockImplementationOnce(async (request, signal) => {
    for (const [model, turn] of [
      ['vision/one', 1],
      ['vision/one', 2],
      ['vision/two', 1],
    ] as const)
      await request.onAttemptLifecycle!({ model, turn, state: 'dispatched' });
    return original(request, signal);
  });
  await automatic('private');
  await engine.flush();
  expect(measure.mock.calls).toEqual([
    ['artifact_count'],
    ['logical_review_count'],
    ...Array(4).fill(['provider_attempt_count']),
    ['duplicate_billable_calls_per_digest'],
  ]);
});

it.each(['pending', 'approved-applying', 'approved'] as const)(
  'holds automatic delivery for a %s sibling target',
  async (status) => {
    const { engine, provenance, state, activity, admit, automatic } = await runtime();
    await automatic('a');
    await state.saveTarget({
      state: status,
      artifactId: 'sibling',
      provenance,
      requestRevisionId: 'a'.repeat(64),
      conflictKey: 'target',
      submissionNonce: 'nonce',
      reportDigest: 'b'.repeat(64),
    });
    await engine.settled();
    expect((await state.list())[0]?.findings).toHaveLength(1);
    expect(activity.beginRound).not.toHaveBeenCalled();
    expect(admit).not.toHaveBeenCalled();
  },
);

it('batches automatic lint and legacy criteria in one pinned review without restoring off rules', async () => {
  const { automatic, engine, matchRules, review, context } = await runtime();
  Object.assign(context, { rubric: [{ id: 'legacy', rule: 'Verify spacing' }] });
  matchRules.mockResolvedValueOnce({
    ...matched,
    rules: [{ ...matched.rules[0]!, model: 'other/model' }],
    disabledRuleIds: ['story.interaction-state-integrity'],
  });
  await automatic('auto');
  await engine.flush();
  expect(matchRules).toHaveBeenCalledTimes(1);
  expect(review).toHaveBeenCalledTimes(1);
  const request = review.mock.calls[0]![0];
  expect(request.rules?.map((rule) => rule.id)).toEqual(['story.layout-overlap-clipping', 'legacy']);
  expect(request.rules?.[0]).not.toHaveProperty('model');
  expect(request.models).toEqual(['vision/one', 'vision/two']);
});

it('matches once per job, batches criteria, and never passes a transition from one still', async () => {
  const { engine, root, provenance, policy, review, matchRules, state } = await runtime();
  policy.automatic = false;
  await engine.record('still', provenance);
  const original = review.getMockImplementation()!;
  review.mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    return {
      ...result,
      evaluations: [
        ...result.evaluations!,
        { ruleId: 'story.interaction-state-integrity', frameId: 'rest', interactionState: 'rest', outcome: 'pass' },
      ],
    };
  });
  await engine.enqueue('still', root);
  await engine.flush();
  expect(matchRules).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ subject: 'story.review', phase: 'after' }),
  );
  expect(review).toHaveBeenCalledTimes(1);
  expect(review.mock.calls[0]?.[0].rules?.map((rule) => rule.id)).toEqual(matched.rules.map((rule) => rule.id));
  const before = (await state.list())[0]!;
  expect(before.evaluations[1]?.outcome).toBe('not-evaluable');
  matchRules.mockResolvedValueOnce({ ...matched, rules: [{ ...matched.rules[0]!, prose: 'New policy' }] });
  await engine.enqueue('still', root);
  await engine.flush();
  expect(review).toHaveBeenCalledTimes(2);
  expect((await state.list())[0]?.digest).not.toBe(before.digest);
});

it('does not dispatch for unreadable policy, no matches or disabled legacy overrides', async () => {
  const { engine, root, provenance, policy, review, matchRules, state, context } = await runtime();
  policy.automatic = false;
  await engine.record('skip', provenance);
  matchRules
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...matched, policyReadable: false, status: 'stale-last-good' })
    .mockResolvedValueOnce({ ...matched, rules: [] });
  for (const reason of ['story-policy-unavailable', 'story-policy-unavailable', 'no-applicable-rules']) {
    expect(await engine.enqueue('skip', root)).toMatchObject({ status: 'unavailable', reason });
  }
  Object.assign(context, { rubric: [{ id: 'story.layout-overlap-clipping', rule: 'legacy override' }] });
  matchRules.mockResolvedValueOnce({ ...matched, rules: [], disabledRuleIds: ['story.layout-overlap-clipping'] });
  expect(await engine.enqueue('skip', root)).toMatchObject({ status: 'unavailable', reason: 'no-applicable-rules' });
  await engine.flush();
  expect(review).not.toHaveBeenCalled();
  expect((await state.list())[0]?.status).not.toBe('completed');
});

it('lets queued and completed explicit work satisfy automatic demand without passing another variant', async () => {
  const { engine, open, limiter, signal, provenance, root, review, state, admit, measure } = await runtime();
  const slots = await Promise.all([limiter.acquire('session', signal), limiter.acquire('session', signal)]);
  await engine.record('requested', provenance);
  await engine.record('other', { ...provenance, resolvedColorScheme: 'light' });
  const owner = await engine.enqueue('requested', root);
  expect(await engine.enqueue('other', root, true)).toEqual(owner);
  expect(engine.listActiveWork()).toHaveLength(1);
  slots.forEach((release) => release());
  await engine.settled();
  const restored = open();
  await restored.recover();
  await restored.enqueue('other', root, true);
  await restored.settled();
  expect(admit).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledOnce();
  expect((await state.list()).find((r) => r.artifactId === 'other')).toMatchObject({
    status: 'rendered',
    evaluations: [],
  });
  await restored.enqueue('other', root);
  await restored.flush();
  expect(review).toHaveBeenCalledTimes(2);
  expect(measure.mock.calls.filter(([name]) => name === 'logical_review_count')).toHaveLength(2);
});

it.each(['queued', 'dispatched', 'unavailable'] as const)(
  'only resumes a known unsent owner after %s',
  async (status) => {
    const { engine, open, root, provenance, state, review, admit, measure, signal, limiter } = await runtime();
    const slots = await Promise.all([limiter.acquire('session', signal), limiter.acquire('session', signal)]);
    await engine.record('owner', provenance);
    await engine.record('joined', provenance);
    await engine.enqueue('owner', root, true);
    await engine.enqueue('joined', root);
    const checkpoint = await state.list();
    engine.cancel();
    await engine.flush();
    slots.forEach((release) => release());
    for (const row of checkpoint) {
      const current = (await state.list()).find((r) => r.reviewId === row.reviewId)!;
      await state.put({ ...row, revision: current.revision + 1, status: row.automatic ? status : 'queued' });
    }
    const restored = open();
    await restored.recover();
    await restored.settled();
    await restored.enqueue('joined', root, true);
    await restored.settled();
    expect(review).toHaveBeenCalledTimes(status === 'queued' ? 1 : 0);
    expect(admit).toHaveBeenCalledTimes(status === 'queued' ? 1 : 0);
    expect(measure.mock.calls.filter(([name]) => name === 'logical_review_count')).toHaveLength(1);
  },
);

it('settles 188 saved variants once and retains the claim across restart and rerender', async () => {
  const { engine, open, provenance, measure, review, state, admit, matchRules } = await runtime();
  const edits = () => new Map([[provenance.componentPath, provenance.fileDigests[provenance.componentPath]!]]);
  for (let i = 0; i < 188; i++) {
    await engine.record(String(i), {
      ...provenance,
      storyExport: i === 0 ? 'Playground' : 'Main',
      viewport: { width: 320 + i, height: 480 },
      resolvedColorScheme: i % 2 ? 'light' : 'dark',
    });
  }
  expect(review).not.toHaveBeenCalled();
  await engine.settled(edits());
  const restored = open();
  await restored.recover();
  await restored.record('rerender', { ...provenance, storyExport: 'Playground' });
  await restored.settled(edits());
  expect(review).toHaveBeenCalledOnce();
  expect(matchRules).toHaveBeenCalledOnce();
  expect(admit).toHaveBeenCalledOnce();
  const rows = await state.list();
  expect(rows.filter((row) => row.evaluations.length).map((row) => row.artifactId)).toEqual(['0']);
  expect(measure.mock.calls.filter(([name]) => name === 'artifact_count')).toHaveLength(189);
  expect(measure.mock.calls.filter(([name]) => name === 'logical_review_count')).toHaveLength(1);
  expect(measure.mock.calls.filter(([name]) => name === 'provider_attempt_count')).toHaveLength(1);
}, 15000);

it('scopes claims to component identity and content, including a later fresh revision', async () => {
  const { engine, provenance, root, context, review, admit, open } = await runtime();
  const file = provenance.componentPath;
  const first = provenance.fileDigests[file]!;
  const other = 'src/Other.tsx';
  const next = 'b'.repeat(64);
  Object.assign(context, { componentPath: other, fileDigests: { ...provenance.fileDigests, [other]: first } });
  await engine.record('other', { ...provenance, componentPath: other, fileDigests: context.fileDigests });
  await engine.settled(new Map([[other, first]]));
  Object.assign(context, { componentPath: file });
  await engine.record('view', provenance);
  await engine.settled(new Map([[file, first]]));
  expect(review).toHaveBeenCalledTimes(2);
  const edits = new Map([[file, next]]);
  await engine.settled(edits);
  expect(review).toHaveBeenCalledTimes(2);
  Object.assign(context, { fileDigests: { ...provenance.fileDigests, [file]: next } });
  await engine.record('fresh', { ...provenance, fileDigests: context.fileDigests });
  await engine.settled(edits);
  const restored = open();
  await restored.recover();
  await restored.enqueue('fresh', root);
  await restored.settled();
  expect(review).toHaveBeenCalledTimes(3);
  expect(admit).toHaveBeenCalledTimes(3);
});

it('binds shared advisory reuse to verified bytes, theme and models without approving a baseline', async () => {
  const { engine, review, root, provenance, png, context, policy, state } = await runtime(true);
  const provider = vi.fn(review.getMockImplementation()!);
  const cache = new Map<string, ReviewResult>();
  review.mockImplementation(async (request, signal) => {
    const key = request.freshness!.evidenceDigest!;
    const hit = cache.get(key);
    if (hit && request.freshness!.reuse === 'review') return hit;
    const result = await provider(request, signal);
    const pass: ReviewResult = {
      ...result,
      findings: [],
      evaluations: result.evaluations!.map((item) => ({ ...item, outcome: 'pass' })),
    };
    cache.set(key, pass);
    return pass;
  });
  async function run(artifactId: string, force = false) {
    await engine.record(artifactId, {
      ...provenance,
      frameManifest: [{ ...provenance.frameManifest[0]!, sha256: sha256(png) }],
    });
    await engine.enqueue(artifactId, root, false, force);
    await engine.flush();
    expect(await engine.status({ artifactId }, root)).toMatchObject({
      status: 'completed',
      humanApproval: 'not-granted',
      targetApprovalStatus: 'none',
    });
  }
  await run('first');
  await run('same');
  expect(review).toHaveBeenCalledTimes(2);
  expect(review.mock.calls[0]![0].freshness).toMatchObject({
    owner: 'po-style-system',
    purpose: 'story.review',
    humanApproval: 'none',
    reuse: 'review',
    evidenceDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(provider).toHaveBeenCalledTimes(1);
  png[8] = 1;
  await run('changed');
  expect(provider).toHaveBeenCalledTimes(2);
  Object.assign(context, { themeVerification: 'unverified' });
  await run('theme');
  policy.models = ['vision/two'];
  await run('model');
  await run('forced', true);
  expect(provider).toHaveBeenCalledTimes(5);
  expect(await state.targets()).toEqual([]);
});

it('rejects a stale frame manifest before legacy completed-row reuse', async () => {
  const { engine, root, provenance, png, review } = await runtime();
  await engine.record('a', provenance);
  await engine.enqueue('a', root);
  await engine.flush();
  png[8] = 1;
  await engine.record('b', provenance);
  expect(await engine.enqueue('b', root)).toMatchObject({ status: 'unavailable', reason: 'stale' });
  expect(review).toHaveBeenCalledTimes(1);
});
