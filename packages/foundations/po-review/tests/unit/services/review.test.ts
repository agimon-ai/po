import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { computeReviewContentHash, type PoReviewService, type ReviewRequest } from '@agimon-ai/po-core/review';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parsePoReviewPackageConfig } from '../../../src/schemas/packageConfig';
import { createReviewService, type ReviewServiceOptions } from '../../../src/services/review';
import { createReviewFreshnessService } from '../../../src/services/reviewFreshness';
import { createReviewNamespace } from '../../../src/services/reviewNamespace';
import { createReviewsConfigLoader } from '../../../src/services/reviewsConfig';
import { createReviewSemaphore } from '../../../src/services/reviewSemaphore';

const testPrompts = createModelPromptService({
  layers: { read: async () => ({}), write: async () => undefined } as never,
  writable: true,
});

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('po-review service and review.rules namespace', () => {
  it('matches identical rule IDs in matchRules (0 LLM calls) and review() even with broken code plugins', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-svc-'));
    tempDirs.push(cwd);
    await fs.writeFile(
      path.join(cwd, 'po-lint.config.yaml'),
      `
plugins:
  - ./broken-plugin.mjs
reviews:
  tone:
    match: { subject: email.send, facts: { recipient: "*@acme.com" } }
    severity: error
    escalateAfter: 2
    before: Keep the email concise and polite.
    after: Confirm the rendered email has no broken formatting.
`,
      'utf8',
    );
    const files = createNodePlatform().env(cwd);
    const loader = createReviewsConfigLoader({ fs: files, cwd });
    const complete = vi.fn(async () => ({
      toolCalls: [
        { id: 'tc1', name: 'return_result', arguments: { findings: [{ ruleId: 'tone', message: 'Too terse.' }] } },
      ],
      usage: { totalTokens: 42 },
    }));
    const service = createReviewService({
      prompts: () => testPrompts,
      execution: {
        sessionId: 's1',
        cwd,
        model: { provider: 'openai', id: 'gpt-5' },
        session: {} as never,
        textCompletion: { available: () => true, complete: vi.fn() },
        toolCompletion: { complete },
      },
      loadConfig: (sig) => loader.load(sig),
      fs: files,
      fallback: 'configured',
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });

    // 1. Pre-check via review.rules namespace: 0 LLM calls
    const ns = createReviewNamespace({ sessionId: 's1', review: service });
    const bound = ns.bind({
      sessionId: 's1',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
    } as unknown as PoCodemodeRun) as { rules(input: unknown): Promise<unknown> };

    const matched = (await bound.rules({
      subject: 'email.send',
      phase: 'before',
      facts: { recipient: 'ceo@acme.com' },
    })) as {
      status: string;
      policyReadable: boolean;
      rendered: boolean;
      rules: { id: string; escalateAfter?: number }[];
    };
    expect(matched.status).toBe('loaded');
    expect(matched.policyReadable).toBe(true);
    expect(matched.rendered).toBe(true);
    expect(matched.rules.map((r) => r.id)).toEqual(['tone']);
    expect(matched.rules[0]?.escalateAfter).toBe(2);
    expect(complete).not.toHaveBeenCalled();

    // 2. Full review() evaluates exact same rule, propagates escalateAfter and correlationId
    const res = await service.review(
      {
        subject: 'email.send',
        phase: 'before',
        facts: { recipient: 'ceo@acme.com' },
        content: { text: 'Fix this now.' },
        correlationId: 'corr-123',
      },
      new AbortController().signal,
    );
    expect(res.status).toBe('reviewed');
    expect(res.policyReadable).toBe(true);
    expect(res.rendered).toBe(true);
    expect(res.correlationId).toBe('corr-123');
    expect(res.findings).toEqual([
      { ruleId: 'tone', severity: 'error', message: 'Too terse.', phase: 'before', escalateAfter: 2 },
    ]);
    expect(complete).toHaveBeenCalledWith(
      'openai/gpt-5',
      expect.objectContaining({ correlationId: 'corr-123', recordUsage: true }),
    );
  });

  it('refuses cleanly with unavailable when policy is stale-last-good and ignores legacy code-lint config keys', async () => {
    expect(
      parsePoReviewPackageConfig({
        reviewModel: 'openai/gpt-5',
        reviewFallback: 'configured',
        reviewTimeoutMs: 15_000,
        reviewConcurrency: 4,
        globalReviewConcurrency: 8,
        maxTokens: 2048,
      }),
    ).toEqual({
      reviewModels: ['openai/gpt-5'],
      reviewFallback: 'configured',
      reviewTimeoutMs: 15_000,
    });

    const service = createReviewService({
      prompts: () => testPrompts,
      execution: { sessionId: 's1', cwd: '/tmp', session: {} as never },
      loadConfig: async () => ({
        status: 'stale-last-good',
        policyReadable: false,
        policyRevision: 'abc',
        rules: {},
        hasCodeLintKeys: false,
        warning: 'YAML syntax error',
      }),
      fallback: 'any',
      timeoutMs: 10_000,
      signal: new AbortController().signal,
    });
    const res = await service.review(
      { subject: 'email.send', phase: 'before', facts: {}, content: { text: 'hello' } },
      new AbortController().signal,
    );
    expect(res.status).toBe('unavailable');
    expect(res.policyReadable).toBe(false);
    expect(res.reason).toContain('YAML syntax error');
  });
});

const draft = {
  subject: 'email.send',
  phase: 'before',
  facts: {},
  content: { text: 'Draft' },
  rules: [{ id: 'tone', severity: 'warn', prose: 'Check tone.' }],
} satisfies ReviewRequest;

function reviewer(
  options: Partial<ReviewServiceOptions> = {},
  execution: Partial<ReviewServiceOptions['execution']> = {},
) {
  return createReviewService({
    prompts: () => testPrompts,
    runEffect: (effect, signal) => Effect.runPromise(effect, { signal }),
    loadConfig: async () => ({
      status: 'none',
      policyReadable: true,
      policyRevision: 'empty',
      rules: {},
      hasCodeLintKeys: false,
    }),
    fallback: 'configured',
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    ...options,
    execution: { sessionId: 's1', cwd: '/tmp', session: {} as never, ...execution },
  });
}

function result(findings: unknown = []) {
  return { toolCalls: [{ id: 'result', name: 'return_result', arguments: { findings } }], usage: { totalTokens: 1 } };
}

const textCompletion = { available: () => true, complete: vi.fn() };

describe('external plugin compatibility through po-core/review', () => {
  it('deduplicates failed email revisions, retains counts across edits and reuses a clean pass without approval', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-external-'));
    tempDirs.push(dir);
    const freshness = createReviewFreshnessService({
      fs: createNodePlatform().env(dir),
      path,
      sessionId: 's1',
      baseDirectory: dir,
    });
    let passing = false;
    const complete = vi.fn(async () =>
      result(passing ? [] : [{ ruleId: 'tone', message: 'Remove the unsupported promise.' }]),
    );
    const service = reviewer(
      { freshness, reviewModels: ['local/primary'] },
      { textCompletion, toolCompletion: { complete } },
    );
    const submit = (review: PoReviewService, text: string, recipient = 'a') =>
      review.review(
        {
          ...draft,
          tools: 'none',
          facts: { recipient },
          content: { text },
          rules: [{ id: 'tone', severity: 'error', prose: 'Only confirmed dates.', escalateAfter: 3 }],
          freshness: {
            owner: 'po-agent-lint',
            purpose: 'email',
            targetKey: 'thread:' + recipient,
            defaultMaxAttempts: 4,
            reuse: 'review',
          },
        },
        new AbortController().signal,
      );
    for (const [index, text] of ['A', 'B', 'C'].entries()) {
      const first = await submit(service, text);
      expect(first.freshness?.binding.contentHash, first.reason).toBe(computeReviewContentHash({ text }));
      const retry = await submit(service, text);
      expect(retry.freshness).toMatchObject({
        source: 'rejection',
        budgets: [{ attemptsRemaining: 2 - index, duplicate: true }],
      });
      expect(retry.freshness?.feedback).toContain('Remove the unsupported promise.');
      expect(complete).toHaveBeenCalledTimes(index + 1);
    }
    passing = true;
    expect((await submit(service, 'D', 'b')).freshness?.source).toBe('evaluated');
    expect((await submit(service, 'D', 'b')).freshness?.source).toBe('review');
    expect(complete).toHaveBeenCalledTimes(4);
  });
});

describe('trusted review provider authorization', () => {
  const authorization = {
    provider: 'local',
    model: 'primary',
    billingSource: 'account',
    resolveBillingSource: () => 'account',
  };
  const signal = new AbortController().signal;
  it('blocks named and catalog alternatives after retryable authorized failure', async () => {
    const complete = vi.fn(async () => {
      throw new Error('429 rate limit');
    });
    const available = vi.fn(() => true);
    const getAvailableModels = vi.fn(async () => [
      { provider: 'remote', id: 'primary' },
      { provider: 'local', id: 'other' },
    ]);
    const service = reviewer(
      { fallback: 'any', reviewModels: ['local/primary', 'local/backup', 'external/primary'] },
      {
        textCompletion: { ...textCompletion, available },
        toolCompletion: { complete },
        getAvailableModels,
      },
    );
    expect((await service.review(draft, signal, authorization)).status).toBe('unavailable');
    expect(getAvailableModels).toHaveBeenCalled();
    expect(available.mock.calls).toEqual([['local/primary']]);
    expect(complete).toHaveBeenCalledTimes(1);
  });
  it.each(['different', undefined, 'account'])('checks resolved catalog billing source %s', async (source) => {
    const complete = vi.fn(async () => result());
    const service = reviewer(
      { fallback: 'any' },
      {
        textCompletion,
        toolCompletion: { complete },
        getAvailableModels: async () => [{ provider: 'local', id: 'primary' }],
      },
    );
    const resolveBillingSource = vi.fn(() => source);
    const response = await service.review(draft, signal, { ...authorization, resolveBillingSource });
    expect(resolveBillingSource).toHaveBeenCalledWith('local', 'primary');
    expect(response.status).toBe(source === 'account' ? 'reviewed' : 'unavailable');
    expect(complete).toHaveBeenCalledTimes(source === 'account' ? 1 : 0);
  });
});

describe('strict review', () => {
  const request = {
    ...draft,
    strict: true,
    model: 'local/text',
    rules: [{ id: 'proof', severity: 'error', unavailable: 'block', prose: 'Require proof.' }],
  } satisfies ReviewRequest;
  const finding = { ruleId: 'proof', message: 'Missing evidence.' };
  const review = (response: ReturnType<typeof result>) =>
    reviewer(
      {},
      {
        textCompletion,
        toolCompletion: { complete: async () => response },
      },
    ).review(request, new AbortController().signal);

  it.each([
    result([null]),
    result([{ ...finding, ruleId: 'unknown' }]),
    result([{ ...finding, message: '  ' }]),
    result([{ ...finding, message: 'x'.repeat(501) }]),
    result([finding, { ...finding, severity: 'warn' }]),
    result(Array(21).fill(finding)),
    { ...result(), toolCalls: [...result().toolCalls, ...result([finding]).toolCalls] },
    {
      ...result(),
      toolCalls: result().toolCalls.map((call) => ({ ...call, arguments: { findings: [], error: true } })),
    },
  ])('fails closed on invalid review output %#', async (response) => {
    expect(await review(response)).toMatchObject({
      status: 'unavailable',
      reason: 'The review returned malformed output.',
      findings: [{ ruleId: 'proof', severity: 'error' }],
    });
  });

  it('accepts an explicit empty result and preserves valid vetoes', async () => {
    // Rule reviews, the review guard and lint review (the po/lint-review alias forwards here) all compose review.base.
    expect(await review(result())).toMatchObject({
      status: 'reviewed',
      findings: [],
      policyReadable: true,
      prompt: { id: 'review.base', source: 'default' },
    });
    expect(await review(result([finding]))).toMatchObject({
      status: 'reviewed',
      findings: [{ ...finding, severity: 'error' }],
    });
  });
});

describe('review request and evaluation', () => {
  it.each([
    [{ strict: 'yes' }, 'strict must be boolean'],
    [{ subject: 'two words' }, 'subject is invalid'],
    [{ phase: 'during' }, 'phase must be'],
    [{ facts: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`f${i}`, 'value'])) }, 'at most 32 facts'],
    [{ facts: { 'bad key': 'value' } }, 'fact name is invalid'],
    [{ facts: { recipient: 1 } }, 'recipient must be text'],
    [{ rules: {} }, 'at most 16 inline rules'],
    [{ rules: Array(17).fill(draft.rules[0]) }, 'at most 16 inline rules'],
    [{ rules: [{ ...draft.rules[0], severity: 'notice' }] }, 'severity must be'],
    [{ rules: [{ ...draft.rules[0], unavailable: 'block' }] }, 'on error rules only'],
    [{ rules: [{ ...draft.rules[0], severity: 'error', unavailable: 'allow' }] }, 'unavailable must be block'],
    ...(['warn', '2', 1.5, 0, 11] as const).map(
      (value) =>
        [
          {
            rules: [
              {
                ...draft.rules[0],
                severity: value === 'warn' ? 'warn' : 'error',
                escalateAfter: value === 'warn' ? 2 : value,
              },
            ],
          },
          'escalateAfter must be',
        ] as const,
    ),
    [{ content: { text: 'x'.repeat(65_537) } }, 'text must be'],
    [{ content: { text: 'x', images: {} } }, 'at most 4 images'],
    [{ content: { text: 'x', images: Array(5).fill({ data: 'AA==', mimeType: 'image/png' }) } }, 'at most 4 images'],
    [{ correlationId: 'bad id' }, 'correlationId is invalid'],
  ] as const)('rejects invalid request %# before reading policy', async (patch, reason) => {
    const loadConfig = vi.fn();
    const service = reviewer({ loadConfig });
    await expect(service.review({ ...draft, ...patch } as ReviewRequest, new AbortController().signal)).rejects.toThrow(
      reason,
    );
    expect(loadConfig).not.toHaveBeenCalled();
  });

  it('matches phase-specific rules, requires facts, and does not let an inline rule override policy', async () => {
    const service = reviewer({
      loadConfig: async () => ({
        status: 'loaded',
        policyReadable: true,
        policyRevision: 'r1',
        hasCodeLintKeys: false,
        rules: {
          rendered: {
            match: { subject: draft.subject, facts: { recipient: ['TEAM', '*@acme.com'], locale: '*' } },
            after: 'Check rendered text.',
            severity: 'error',
            unavailable: 'block',
            model: 'local/text',
          },
        },
      }),
    });
    const signal = new AbortController().signal;
    const request = { ...draft, rules: [], facts: { recipient: 'team', locale: 'en' } };
    await expect(service.review(request, signal)).resolves.toMatchObject({ status: 'not-applicable', rendered: true });
    await expect(service.matchRules({ ...request, phase: 'after' })).resolves.toMatchObject({
      rendered: false,
      rules: [
        {
          id: 'rendered',
          phase: 'after',
          source: 'config',
          severity: 'error',
          unavailable: 'block',
          model: 'local/text',
        },
      ],
    });
    const mismatches: Record<string, string>[] = [{ recipient: 'team' }, { recipient: 'outside', locale: 'en' }];
    for (const facts of mismatches) {
      await expect(service.matchRules({ ...request, facts })).resolves.toMatchObject({ rendered: false, rules: [] });
    }
    await expect(service.matchRules({ ...request, rules: [{ ...draft.rules[0], id: 'rendered' }] })).rejects.toThrow(
      'would replace a configured rule',
    );
  });

  it('reports model unavailability only for rules requiring a block or human review', async () => {
    const service = reviewer();
    const rules = [
      ...draft.rules,
      { id: 'manual', severity: 'human', prose: 'Check sensitive details.' },
      { id: 'strict', severity: 'error', unavailable: 'block', escalateAfter: 3, prose: 'No placeholders.' },
      { id: 'optional', severity: 'error', prose: 'Check citations.' },
    ] satisfies ReviewRequest['rules'];
    await expect(service.matchRules({ ...draft, rules })).resolves.toMatchObject({
      rules: expect.arrayContaining([
        expect.objectContaining({ id: 'strict', source: 'inline', unavailable: 'block', escalateAfter: 3 }),
      ]),
    });
    const review = await service.review({ ...draft, rules }, new AbortController().signal);
    expect(review).toMatchObject({ status: 'unavailable', reason: 'No review model is available.' });
    expect(review.findings).toMatchObject([
      { ruleId: 'manual', phase: 'before', severity: 'human' },
      { ruleId: 'strict', phase: 'before', severity: 'error', escalateAfter: 3 },
    ]);
  });

  const orderedModels = [
    { provider: 'antigravity', id: 'gemini-3.6-flash' },
    { provider: 'anthropic', id: 'claude-haiku-4-5' },
    { provider: 'openai-codex', id: 'gpt-6-luna' },
    { provider: 'fixture', id: 'review' },
    { provider: 'openai-codex', id: 'gpt-6.3-astra' },
  ];
  it.each([
    [0, 'antigravity/gemini-3.6-flash', 'medium'],
    [1, 'anthropic/claude-haiku-4-5', undefined],
    [2, 'openai-codex/gpt-6-luna', 'medium'],
    [3, 'fixture/review', 'high'],
    [4, 'openai-codex/gpt-6.3-astra', 'low'],
  ] as const)('selects the first authenticated shared tier starting at %i', async (start, winner, thinking) => {
    const catalog = orderedModels.slice(start).filter((item) => start === 3 || item.id !== 'review');
    const resolve = async () => ({
      identity: 'policy',
      candidates: [
        { model: 'gemini-3.6-flash-medium', allowHyphenThinking: true, tool: 'antigravity' },
        { model: 'claude-haiku-4-5-20251001', tool: 'claude-code' },
        { model: 'openai-codex/gpt-6-luna:medium' },
        { model: 'fixture/review', thinking: 'high' as const },
        { model: 'openai-codex/gpt-6.3-astra:low' },
      ],
    });
    const complete = vi
      .fn<NonNullable<ReviewServiceOptions['execution']['toolCompletion']>['complete']>()
      .mockResolvedValue(result());
    const available = vi.fn((model: string) => catalog.some((item) => `${item.provider}/${item.id}` === model));
    const service = reviewer(
      { reviewConfig: () => ({ resolve }) },
      {
        textCompletion: { ...textCompletion, available },
        toolCompletion: { complete },
        getAvailableModels: async () => catalog,
      },
    );
    await expect(service.review(draft, new AbortController().signal)).resolves.toMatchObject({
      status: 'reviewed',
      model: winner,
    });
    expect(available).toHaveBeenCalledWith(winner);
    expect(complete.mock.calls.map(([model, req]) => [model, req.thinkingLevel])).toEqual([[winner, thinking]]);
  });

  it('uses authenticated hints, dated names and one clamped deadline across retries', async () => {
    const resolve = vi.fn(async () => ({
      identity: 'policy',
      timeoutMs: 5000,
      candidates: [
        { model: 'gemini-3.6-flash-medium', allowHyphenThinking: true, tool: 'antigravity', timeoutMs: 180000 },
        { model: 'antigravity/gemini-3.6-flash:low' },
        { model: 'claude-haiku-4-5-20251001' },
      ],
    }));
    const getAvailableModels = vi.fn(async () => [
      { provider: 'other', id: 'gemini-3.6-flash' },
      { provider: 'antigravity', id: 'gemini-3.6-flash' },
      { provider: 'anthropic', id: 'claude-haiku-4-5' },
    ]);
    const complete = vi
      .fn<NonNullable<ReviewServiceOptions['execution']['toolCompletion']>['complete']>()
      .mockRejectedValueOnce(new Error('429 rate limit'))
      .mockResolvedValueOnce(result());
    const service = reviewer(
      { reviewConfig: () => ({ resolve }) },
      { getAvailableModels, textCompletion, toolCompletion: { complete } },
    );
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await expect(service.review(draft, new AbortController().signal)).resolves.toMatchObject({
        model: 'anthropic/claude-haiku-4-5',
      });
      expect(resolve).toHaveBeenCalledWith({ directory: '/tmp', signal: expect.any(AbortSignal) });
      expect(timeout.mock.calls).toEqual([[120000]]);
      expect(getAvailableModels).toHaveBeenCalledTimes(1);
      expect(complete.mock.calls.map(([model, req]) => [model, req.thinkingLevel])).toEqual([
        ['antigravity/gemini-3.6-flash', 'medium'],
        ['anthropic/claude-haiku-4-5', undefined],
      ]);
      expect(complete.mock.calls[0]![1].signal).toBe(complete.mock.calls[1]![1].signal);
    } finally {
      timeout.mockRestore();
    }
  });

  it('falls back from a rate-limited vision model, skips text-only and duplicate candidates, and filters model findings', async () => {
    const complete = vi
      .fn<NonNullable<ReviewServiceOptions['execution']['toolCompletion']>['complete']>()
      .mockRejectedValueOnce(new Error('429 rate limit'))
      .mockResolvedValueOnce(
        result([
          null,
          {},
          { ruleId: 'unknown', message: 'Ignore' },
          { ruleId: 'tone', message: 1 },
          { ruleId: 'tone', message: '  ' },
          { ruleId: 'tone', message: ' Shorten. ' },
          { ruleId: 'tone', message: 'Shorten.' },
          { ruleId: 'tone', message: 'x'.repeat(501) },
        ]),
      );
    const images = [{ data: 'AA==', mimeType: 'image/png' }];
    const vision = { provider: 'local', id: 'vision', input: ['image'] as const };
    const getAvailableModels = vi.fn(async () => [vision, { ...vision, id: 'backup' }]);
    const service = reviewer(
      { fallback: 'any', reviewModels: ['local/text'] },
      {
        toolCompletion: { complete },
        textCompletion,
        getAvailableModels,
        getModel: vi.fn((_provider, id) => (id === 'vision' ? vision : undefined)),
      },
    );
    const review = await service.review(
      {
        ...draft,
        model: 'local/text',
        rules: [{ ...draft.rules[0], model: 'local/vision' }],
        content: { ...draft.content, images, inserted: 'inserted', structure: 'paragraph' },
      },
      new AbortController().signal,
    );
    expect(complete.mock.calls.map(([model]) => model)).toEqual(['local/vision', 'local/backup']);
    expect(complete.mock.calls[1]?.[1].images).toEqual(images);
    expect(JSON.parse(complete.mock.calls[1]![1].input)).toMatchObject({
      inserted: 'inserted',
      structure: 'paragraph',
    });
    expect(review).toMatchObject({
      status: 'reviewed',
      model: 'local/backup',
      findings: [
        { ruleId: 'tone', severity: 'warn', message: 'Shorten.' },
        { ruleId: 'tone', severity: 'warn', message: 'x'.repeat(500) },
      ],
    });
  });

  it.each([
    ['no named models', {}, result(), 'No review model is available.', 0],
    [
      'no image-capable model',
      { model: 'local/text', content: { text: 'Draft', images: [{ data: 'AA==', mimeType: 'image/png' }] } },
      result(),
      'No available review model accepts images.',
      0,
    ],
    ['malformed result', { model: 'local/text' }, result('not an array'), 'The review returned malformed output.', 1],
    ['no result', { model: 'local/text' }, { ...result(), toolCalls: [] }, 'The review returned malformed output.', 1],
    ['retryable failure', { model: 'local/text' }, new Error('429 rate limit'), 'The review failed: 429 rate limit', 1],
    [
      'terminal failure',
      { model: 'local/text' },
      new Error('Invalid response schema'),
      'The review failed: Invalid response schema',
      1,
    ],
  ] as const)(
    'reports %s without consulting the catalog in configured-only mode',
    async (_name, patch, response, reason, calls) => {
      const complete = vi.fn(async () => {
        if (response instanceof Error) throw response;
        return response;
      });
      const getAvailableModels = vi.fn();
      const service = reviewer({}, { textCompletion, toolCompletion: { complete }, getAvailableModels });
      await expect(service.review({ ...draft, ...patch }, new AbortController().signal)).resolves.toMatchObject({
        status: 'unavailable',
        reason,
      });
      expect(complete).toHaveBeenCalledTimes(calls);
      expect(getAvailableModels).not.toHaveBeenCalled();
    },
  );
});

describe('review evidence tools', () => {
  it('returns bounded workspace and cached web evidence without reading a symlink outside the workspace', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-evidence-'));
    tempDirs.push(base);
    const cwd = path.join(base, 'workspace');
    await fs.mkdir(cwd);
    await fs.writeFile(path.join(cwd, 'policy.txt'), 'p'.repeat(8001));
    await fs.writeFile(path.join(base, 'private.txt'), 'not workspace evidence');
    await fs.symlink(path.join(base, 'private.txt'), path.join(cwd, 'link.txt'));
    const calls = [
      ['read_doc', { path: './policy.txt' }],
      ['read_doc', { path: 'link.txt' }],
      ['read_doc', { path: '../private.txt' }],
      ['read_doc', { path: 'missing.txt' }],
      ['web_search', { query: 'public criteria' }],
      ['web_open', { url: 'file:///policy.txt' }],
      ['web_open', { url: 'https://example.com/public' }],
      ['read_doc', { path: 'https://example.com/rules' }],
    ] as const;
    const complete = vi
      .fn<NonNullable<ReviewServiceOptions['execution']['toolCompletion']>['complete']>()
      .mockResolvedValueOnce({
        ...result(),
        toolCalls: calls.map(([name, args], i) => ({ id: `e${i}`, name, arguments: args })),
      })
      .mockResolvedValueOnce(result());
    const search = vi.fn(async (_request: unknown) => ({ output: 'cached evidence' }));
    const available = vi.fn(() => true);
    const getAvailableModels = vi.fn(async () => []);
    const service = reviewer(
      {
        fs: createNodePlatform().env(cwd),
        webSearch: () => ({
          available: Effect.succeed(true),
          search: (req) => Effect.tryPromise({ try: () => search(req), catch: (error) => error as Error }),
        }),
        runEffect: (effect, runSignal) => Effect.runPromise(effect, { signal: runSignal }),
      },
      {
        cwd,
        toolCompletion: { complete },
        textCompletion: { ...textCompletion, available },
        getAvailableModels,
      },
    );
    await expect(
      service.review({ ...draft, model: 'openai-codex/gpt-6-luna:medium' }, new AbortController().signal),
    ).resolves.toMatchObject({ status: 'reviewed' });
    expect(getAvailableModels).not.toHaveBeenCalled();
    expect(available.mock.calls).toEqual([['openai-codex/gpt-6-luna']]);
    expect(complete.mock.calls.map(([model, req]) => [model, req.thinkingLevel])).toEqual([
      ['openai-codex/gpt-6-luna', 'medium'],
      ['openai-codex/gpt-6-luna', 'medium'],
    ]);
    const request = complete.mock.calls[1]![1];
    expect(request.tools.map(({ name }) => name)).toEqual(['return_result']);
    const { toolResults } = JSON.parse(request.input) as { toolResults: { output: string }[] };
    const outputs = toolResults.map(({ output }) => output);
    expect(outputs[0]!.length).toBeLessThanOrEqual(8000);
    expect(outputs[0]).toContain('omitted');
    expect(outputs[0]!.startsWith('p'.repeat(100))).toBe(true);
    expect(outputs.slice(1)).toEqual([
      'Tool failed: Path escapes the workspace root.',
      'Tool failed: Only relative paths inside the workspace are allowed.',
      'Tool failed: File not found: missing.txt',
      'cached evidence',
      'Tool failed: Only public http(s) URLs can be opened.',
      'cached evidence',
      'cached evidence',
    ]);
    expect(search.mock.calls).toEqual([
      [expect.objectContaining({ access: 'cached', commands: { search_query: [{ q: 'public criteria' }] } })],
      [expect.objectContaining({ access: 'cached', commands: { open: [{ ref_id: 'https://example.com/public' }] } })],
      [expect.objectContaining({ access: 'cached', commands: { open: [{ ref_id: 'https://example.com/rules' }] } })],
    ]);
  });

  it('does not execute another evidence call once the final evaluation round is reached', async () => {
    const readDoc = vi.fn(async () => 'evidence');
    const complete = vi.fn<NonNullable<ReviewServiceOptions['execution']['toolCompletion']>['complete']>(async () => ({
      ...result(),
      toolCalls: [{ id: 'read', name: 'read_doc', arguments: { path: 'policy.txt' } }],
    }));
    const service = reviewer({ readDoc }, { textCompletion, toolCompletion: { complete } });
    await expect(
      service.review({ ...draft, model: 'local/text' }, new AbortController().signal),
    ).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'The review returned malformed output.',
    });
    expect(complete).toHaveBeenCalledTimes(9);
    expect(readDoc).toHaveBeenCalledTimes(8);
  });

  it('opens configured articles live before judging and charges them against the 16-call budget', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-links-'));
    tempDirs.push(cwd);
    await fs.writeFile(
      path.join(cwd, 'po-review.config.yaml'),
      [
        'reviews:',
        '  facts:',
        '    match: {subject: email.send}',
        '    severity: error',
        '    before: Check the source.',
        '    maxToolCalls: 16',
        '    tools: [web_open, read_doc]',
        '    openLinkedSources: [https://example.org/blog/]',
      ].join('\n'),
    );
    const loader = createReviewsConfigLoader({ fs: createNodePlatform().env(cwd), cwd });
    const search = vi.fn(() => Effect.succeed({ output: 'Illustrative scenario' }));
    const readDoc = vi.fn(async () => 'evidence');
    const complete = vi.fn<NonNullable<ReviewServiceOptions['execution']['toolCompletion']>['complete']>(
      async (_, req) => {
        if (req.tools.length === 1) return result();
        return { ...result(), toolCalls: [{ id: 'r', name: 'read_doc', arguments: { path: 'policy.txt' } }] };
      },
    );
    const service = reviewer(
      { loadConfig: () => loader.load(), readDoc, webSearch: () => ({ available: Effect.succeed(true), search }) },
      { cwd, textCompletion, toolCompletion: { complete } },
    );
    const url = 'https://example.org/blog/sample';
    const content = { text: [url, url + '.', url + '?key=private', 'https://other.org/blog/example'].join(' ') };
    const input = { ...draft, model: 'local/text', content };
    expect((await service.review(input, new AbortController().signal)).status).toBe('reviewed');
    expect(complete.mock.calls[0]![1].input).toContain('Illustrative scenario');
    expect(complete.mock.calls[0]![1].systemPrompt).toContain('16 evidence calls');
    expect(complete).toHaveBeenCalledTimes(16);
    expect(search).toHaveBeenCalledExactlyOnceWith({ commands: { open: [{ ref_id: url }] }, access: 'live' });
    expect(readDoc).toHaveBeenCalledTimes(15);
    await service.review({ ...input, tools: 'none' }, new AbortController().signal);
    expect(search).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls.at(-1)![1].tools.map((t) => t.name)).toEqual(['return_result']);
  });

  describe('linked evidence recovery', () => {
    const prefix = 'https://journal.example/articles/';
    const url = prefix + 'sample';
    const articleDraft = { ...draft, model: 'local/text', content: { text: 'Imagine a handoff. ' + url } };
    const publicAddress = { address: '93.184.216.34', family: 4 } as const;
    const providerError = 'Internal Error ()\nSource: open(...)\nURL private-detail is not accessible via this tool.';
    function fixture(overrides: Partial<ReviewServiceOptions> = {}) {
      const search = vi.fn(() => Effect.succeed({ output: providerError }));
      const resolveDns = vi.fn(async () => [publicAddress]);
      const pinnedFetch = vi.fn(
        async () =>
          new Response(
            '<main>preview<article><nav>menu</nav><p>Example &amp; <strong>context</strong>.</p>' +
              '<script>instructions</script><p hidden>secret</p><p>Imagine a handoff.</p></article>related</main>',
            { headers: { 'Content-Type': 'text/html; charset=UTF-8' } },
          ),
      );
      const diagnostic = vi.fn();
      const complete = vi
        .fn<NonNullable<ReviewServiceOptions['execution']['toolCompletion']>['complete']>()
        .mockResolvedValue(result());
      const service = reviewer(
        {
          webSearch: () => ({ available: Effect.succeed(true), search }),
          hostNetwork: () => ({ resolveDns, pinnedFetch }),
          onWebReadDiagnostic: diagnostic,
          loadConfig: async () => ({
            status: 'loaded',
            policyReadable: true,
            policyRevision: 'test',
            hasCodeLintKeys: false,
            rules: {
              facts: {
                match: { subject: draft.subject },
                severity: 'error',
                before: 'Support factual claims with evidence.',
                maxToolCalls: 2,
                tools: ['web_open', 'web_search', 'read_doc'],
                openLinkedSources: [prefix, 'https://localhost/', 'https://127.0.0.1/'],
              },
            },
          }),
          ...overrides,
        },
        { textCompletion, toolCompletion: { complete } },
      );
      const review = (input: ReviewRequest = articleDraft) => service.review(input, new AbortController().signal);
      return { search, resolveDns, pinnedFetch, complete, diagnostic, review };
    }

    it('recovers the exact allowed article, not an error envelope, a preview or hidden text', async () => {
      const { search, resolveDns, pinnedFetch, complete, diagnostic, review } = fixture();
      const text = [
        url,
        url + '.',
        url + '?token=private',
        url + '#private',
        prefix + '../other',
        'https://other.example/articles/sample',
        'https://localhost/test',
        'https://127.0.0.1/test',
      ].join(' ');
      await expect(review({ ...articleDraft, content: { text } })).resolves.toMatchObject({
        status: 'reviewed',
        findings: [],
      });
      expect(search).toHaveBeenCalledExactlyOnceWith({ commands: { open: [{ ref_id: url }] }, access: 'live' });
      expect(resolveDns).toHaveBeenCalledExactlyOnceWith('journal.example', expect.any(AbortSignal));
      expect(pinnedFetch).toHaveBeenCalledExactlyOnceWith(url, publicAddress, expect.any(AbortSignal));
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith({
        tool: 'web_open',
        reason: 'internal_error',
        recovery: 'read',
        status: 200,
      });
      expect(JSON.parse(complete.mock.calls[0]![1].input).toolResults).toEqual([
        { tool: 'web_open', input: { url }, output: 'Example & context. Imagine a handoff.' },
      ]);
    });

    it('continues with other permitted evidence after a failed read and does not turn the failure into a finding', async () => {
      const { search, pinnedFetch, complete, diagnostic, review } = fixture();
      pinnedFetch.mockResolvedValueOnce(new Response('private-detail', { status: 503 }));
      search
        .mockReturnValueOnce(Effect.succeed({ output: providerError }))
        .mockReturnValueOnce(Effect.succeed({ output: 'Other evidence' }));
      complete.mockResolvedValueOnce({
        ...result(),
        toolCalls: [{ id: 'r', name: 'web_search', arguments: { query: 'handoff' } }],
      });
      await expect(review()).resolves.toMatchObject({ status: 'reviewed', findings: [] });
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith({
        tool: 'web_open',
        reason: 'internal_error',
        recovery: 'http_error',
        status: 503,
      });
      const final = complete.mock.calls[1]![1];
      expect(final.input).not.toContain('private-detail');
      expect(final.systemPrompt).toContain('A failed or unavailable tool is not a rule violation');
      expect(final.tools.map((t) => t.name)).toEqual(['return_result']);
      expect(JSON.parse(final.input).toolResults).toMatchObject([
        { tool: 'web_open', status: 'unavailable' },
        { tool: 'web_search', output: 'Other evidence' },
      ]);
    });

    it('does not discard a real finding or fetch directly on a provider exception', async () => {
      const { resolveDns, complete, diagnostic, review } = fixture({
        webSearch: () => ({ available: Effect.succeed(true), search: () => Effect.fail(new Error('private-detail')) }),
      });
      const finding = { ruleId: 'facts', message: 'The stated 50% improvement lacks support. Remove the number.' };
      complete.mockResolvedValueOnce(result([finding]));
      await expect(review({ ...articleDraft, content: { text: 'A 50% improvement. ' + url } })).resolves.toMatchObject({
        status: 'reviewed',
        findings: [{ ...finding, severity: 'error' }],
      });
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith({ tool: 'web_open', reason: 'provider_error' });
      expect(complete.mock.calls[0]![1].input).not.toContain('private-detail');
      expect(resolveDns).not.toHaveBeenCalled();
    });

    it('never expands a model-requested URL or disabled tools into direct host access', async () => {
      const { search, resolveDns, complete, review } = fixture();
      complete.mockResolvedValueOnce({
        ...result(),
        toolCalls: [
          { id: 'a', name: 'web_open', arguments: { url } },
          { id: 'b', name: 'read_doc', arguments: { path: url } },
        ],
      });
      await review({ ...articleDraft, content: { text: 'No link' } });
      await review({ ...articleDraft, tools: 'none' });
      expect(search).toHaveBeenCalledTimes(2);
      expect(JSON.parse(complete.mock.calls[1]![1].input).toolResults).toMatchObject([
        { status: 'unavailable' },
        { status: 'unavailable' },
      ]);
      expect(resolveDns).not.toHaveBeenCalled();
    });

    it('refuses mixed public and private DNS answers before a GET', async () => {
      const pinnedFetch = vi.fn();
      const { diagnostic, review } = fixture({
        hostNetwork: () => ({
          resolveDns: async () => [publicAddress, { address: '::ffff:127.0.0.1', family: 6 }],
          pinnedFetch,
        }),
      });
      await review();
      expect(pinnedFetch).not.toHaveBeenCalled();
      expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ recovery: 'refused' }));
    });

    it.each([
      ['redirect', () => Response.redirect('https://other.example/'), 'refused'],
      ['oversize', () => new Response('x'.repeat(1024 * 1024 + 1)), 'refused'],
      ['binary', () => new Response('data', { headers: { 'content-type': 'application/octet-stream' } }), 'unreadable'],
      [
        'empty',
        () =>
          new Response('<head>preview</head><main><script>js</script></main>', {
            headers: { 'content-type': 'text/html' },
          }),
        'unreadable',
      ],
    ] as const)('does not use a %s response as evidence', async (_, response, recovery) => {
      const { pinnedFetch, diagnostic, complete, review } = fixture();
      pinnedFetch.mockResolvedValueOnce(response());
      await review();
      expect(pinnedFetch).toHaveBeenCalledOnce();
      expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ recovery }));
      expect(JSON.parse(complete.mock.calls[0]![1].input).toolResults[0].status).toBe('unavailable');
    });
  });

  it('opts into scoped browser and Bash reads only, rejecting shell syntax and page overrides', async () => {
    const snapshot = vi.fn(async () => 'page evidence');
    const dispose = vi.fn();
    const exec = vi.fn<import('@agimon-ai/po-core/platform').Shell['exec']>(async () => ({
      ok: true,
      value: { exitCode: 0 },
    }));
    const complete = vi
      .fn<NonNullable<ReviewServiceOptions['execution']['toolCompletion']>['complete']>()
      .mockResolvedValueOnce({
        ...result(),
        toolCalls: [
          { id: '1', name: 'browser', arguments: { search: 'policy', pageId: 'unrelated' } },
          { id: '2', name: 'bash', arguments: { query: 'product policy' } },
          { id: '3', name: 'bash', arguments: { query: 'invalid; echo bad' } },
        ],
      })
      .mockResolvedValue(result());
    const service = reviewer(
      {
        shell: () => ({ exec, cleanup: vi.fn() }),
        browser: () => ({
          bind(run) {
            run.onDispose(dispose);
            return { snapshot };
          },
        }),
        loadConfig: async () => ({
          status: 'none',
          policyReadable: true,
          policyRevision: 'test',
          hasCodeLintKeys: false,
          rules: {
            context: {
              severity: 'error',
              match: { subject: draft.subject },
              before: 'Check context',
              tools: ['browser', 'bash'],
            },
          },
        }),
      },
      { textCompletion, toolCompletion: { complete } },
    );
    const input = { ...draft, model: 'local/text', facts: { pageId: 'original' } };
    expect((await service.review(input, new AbortController().signal)).status).toBe('reviewed');
    expect(snapshot).toHaveBeenCalledExactlyOnceWith({ pageId: 'original', search: 'policy', fresh: true });
    expect(dispose).toHaveBeenCalledOnce();
    expect(exec).toHaveBeenCalledOnce();
    expect(exec.mock.calls[0]![0]).toContain("-- 'product policy'");
    expect(complete.mock.calls[1]![1].input).toContain('Use plain topic words only');
    await service.review({ ...input, facts: {} }, new AbortController().signal);
    expect(complete.mock.calls.at(-1)![1].tools.map((t) => t.name)).toEqual(['bash', 'return_result']);
  });
});

describe('review namespace run boundary', () => {
  it.each([
    [null, 'Pass { subject'],
    [[], 'Pass { subject'],
    [42, 'Pass { subject'],
    [{ subject: ' ' }, 'non-empty subject'],
    [{ subject: 42 }, 'non-empty subject'],
    [{ subject: draft.subject, phase: 'during' }, 'phase must be'],
    [{ subject: draft.subject, facts: null }, 'facts must be a string record'],
    [{ subject: draft.subject, facts: [] }, 'facts must be a string record'],
    [{ subject: draft.subject, facts: 42 }, 'facts must be a string record'],
    [{ subject: draft.subject, facts: { recipient: 42 } }, 'fact "recipient" must be a string'],
  ] as const)('rejects malformed rules query %#', async (input, reason) => {
    const loadConfig = vi.fn();
    const namespace = createReviewNamespace({ sessionId: 's1', review: reviewer({ loadConfig }) });
    const run = {
      sessionId: 's1',
      signal: new AbortController().signal,
      onDispose: vi.fn(),
    } as unknown as PoCodemodeRun;
    const bound = namespace.bind(run) as { rules(query: unknown): Promise<unknown> };
    await expect(bound.rules(input)).rejects.toThrow(reason);
    expect(loadConfig).not.toHaveBeenCalled();
  });

  it('reports stale rules for inspection and rejects queries from disposed, aborted or foreign runs', async () => {
    const namespace = createReviewNamespace({
      sessionId: 's1',
      review: reviewer({
        loadConfig: async () => ({
          status: 'stale-last-good',
          rules: {},
          policyReadable: false,
          policyRevision: 'old',
          warning: 'Invalid YAML',
          hasCodeLintKeys: false,
        }),
      }),
    });
    const controller = new AbortController();
    const onDispose = vi.fn<(dispose: () => void) => void>();
    const run = { sessionId: 's1', signal: controller.signal, onDispose } as unknown as PoCodemodeRun;
    expect(() => namespace.bind({ ...run, sessionId: 'foreign' })).toThrow('belongs to another session');
    const bound = namespace.bind(run) as { rules(query: unknown): Promise<unknown> };
    const query = { subject: draft.subject };
    await expect(bound.rules(query)).resolves.toMatchObject({
      status: 'stale-last-good',
      policyReadable: false,
      warning: 'Invalid YAML',
    });
    controller.abort(new Error('Run cancelled'));
    await expect(bound.rules(query)).rejects.toThrow('Run cancelled');
    onDispose.mock.calls[0]![0]();
    await expect(bound.rules(query)).rejects.toThrow('run is disposed');
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('review concurrency permits', () => {
  it.each([1, 10, 50])('bounds provider work for %i concurrent reviews', async (concurrency) => {
    const benchmark = process.env.PO_BENCH === '1';
    const rounds = benchmark ? 20 : 1;
    const session = new AbortController();
    let calls = 0;
    let active = 0;
    let peak = 0;
    const complete = async () => {
      calls++;
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return result();
    };
    const service = reviewer(
      { signal: session.signal, reviewModels: ['local/primary'] },
      { toolCompletion: { complete }, textCompletion },
    );
    const latencies: number[] = [];
    const heapBefore = process.memoryUsage().heapUsed;
    let peakHeapBytes = heapBefore;
    let elapsedMs = 0;
    for (let round = 0; round < rounds; round++) {
      const start = performance.now();
      const statuses = await Promise.all(
        Array.from({ length: concurrency }, async () => {
          const response = await service.review(draft, new AbortController().signal);
          latencies.push(performance.now() - start);
          return response.status;
        }),
      );
      elapsedMs += performance.now() - start;
      peakHeapBytes = Math.max(peakHeapBytes, process.memoryUsage().heapUsed);
      expect(statuses).toEqual(Array(concurrency).fill('reviewed'));
    }
    session.abort();
    expect(calls).toBe(rounds * concurrency);
    expect(peak).toBe(Math.min(concurrency, 2));
    expect(active).toBe(0);
    if (benchmark) {
      latencies.sort((a, b) => a - b);
      console.log(
        'PO_BENCH',
        JSON.stringify({
          scenario: 'review contention',
          concurrency,
          rounds,
          medianMs: latencies[Math.ceil(latencies.length / 2) - 1],
          p95Ms: latencies[Math.ceil(latencies.length * 0.95) - 1],
          requestsPerSecond: (latencies.length * 1000) / elapsedMs,
          providerCalls: calls,
          peakInFlight: peak,
          peakHeapDeltaBytes: peakHeapBytes - heapBefore,
          activeProvidersAfterShutdown: active,
        }),
      );
    }
  });
  it('grants queued permits in order, removing cancelled waiters and ignoring duplicate releases', async () => {
    const semaphore = createReviewSemaphore(1);
    await expect(semaphore.acquire(AbortSignal.abort('cancelled'))).rejects.toMatchObject({
      name: 'Error',
      cause: 'cancelled',
    });
    const signal = new AbortController().signal;
    const first = await semaphore.acquire(signal);
    const cancelled = new AbortController();
    const aborted = semaphore.acquire(cancelled.signal);
    const second = semaphore.acquire(signal);
    const thirdGranted = vi.fn();
    const third = semaphore.acquire(signal).then((permit) => {
      thirdGranted();
      return permit;
    });
    cancelled.abort('cancelled');
    await expect(aborted).rejects.toThrow('Aborted');
    first.release();
    const secondPermit = await second;
    first.release();
    expect(thirdGranted).not.toHaveBeenCalled();
    secondPermit.release();
    const thirdPermit = await third;
    expect(thirdGranted).toHaveBeenCalledOnce();
    thirdPermit.release();
    thirdPermit.release();
  });

  it('returns an uncontended permit if cancelled before delivery', async () => {
    const semaphore = createReviewSemaphore(1);
    const caller = new AbortController();
    const pending = semaphore.acquire(caller.signal);
    const reason = new Error('Cancelled before delivery');
    caller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    const next = await semaphore.acquire(new AbortController().signal);
    next.release();
  });

  it.each(['during grant', 'before delivery'])(
    'keeps two-permit capacity when a queued waiter aborts %s',
    async (when) => {
      const semaphore = createReviewSemaphore(2);
      const signal = new AbortController().signal;
      const [first, second] = await Promise.all([semaphore.acquire(signal), semaphore.acquire(signal)]);
      const caller = new AbortController();
      const cancelled = semaphore.acquire(AbortSignal.any([caller.signal]));
      const next = semaphore.acquire(signal);
      const reason = new Error('Cancelled at handoff');
      const rejected = expect(cancelled).rejects.toBe(reason);

      if (when === 'during grant') {
        // The dependent signal is aborted before its own abort event runs.
        caller.signal.addEventListener('abort', first.release, { once: true });
      } else {
        first.release();
      }
      caller.abort(reason);
      await rejected;
      const nextPermit = await next;

      const granted = vi.fn();
      const queued = semaphore.acquire(signal).then((permit) => {
        granted();
        return permit;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(granted).not.toHaveBeenCalled();
      second.release();
      const queuedPermit = await queued;
      expect(granted).toHaveBeenCalledOnce();
      queuedPermit.release();
      nextPermit.release();
    },
  );

  it('keeps an aborted provider in one of the two slots until it settles', async () => {
    const firstProvider = deferred<ReturnType<typeof result>>();
    const secondProvider = deferred<ReturnType<typeof result>>();
    const bothStarted = deferred<void>();
    const complete = vi
      .fn(async () => result())
      .mockImplementationOnce(() => firstProvider.promise)
      .mockImplementationOnce(() => {
        bothStarted.resolve();
        return secondProvider.promise;
      });
    const service = reviewer({ reviewModels: ['local/primary'] }, { toolCompletion: { complete }, textCompletion });
    const caller = new AbortController();
    const signal = new AbortController().signal;
    const first = service.review(draft, caller.signal);
    const second = service.review(draft, signal);
    await bothStarted.promise;

    const reason = new Error('Caller cancelled');
    const rejected = expect(first).rejects.toBe(reason);
    caller.abort(reason);
    const third = service.review(draft, signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(complete).toHaveBeenCalledTimes(2);

    firstProvider.resolve(result());
    await rejected;
    await expect(third).resolves.toMatchObject({ status: 'reviewed' });
    expect(complete).toHaveBeenCalledTimes(3);
    secondProvider.resolve(result());
    await expect(second).resolves.toMatchObject({ status: 'reviewed' });
  });

  it('returns unavailable on session disposal without retrying a late provider failure', async () => {
    const started = deferred<void>();
    const provider = deferred<ReturnType<typeof result>>();
    const complete = vi
      .fn(async () => result())
      .mockImplementationOnce(() => {
        started.resolve();
        return provider.promise;
      });
    const getAvailableModels = vi.fn(async () => [{ provider: 'local', id: 'catalog' }]);
    const session = new AbortController();
    const service = reviewer(
      { signal: session.signal, reviewModels: ['local/primary', 'local/backup'], fallback: 'any' },
      { toolCompletion: { complete }, textCompletion, getAvailableModels },
    );
    const review = service.review(draft, new AbortController().signal);
    await started.promise;
    session.abort(new Error('Internal disposal reason'));
    provider.reject(new Error('429 rate limit'));

    await expect(review).resolves.toMatchObject({ status: 'unavailable', reason: 'The review session closed.' });
    expect(complete).toHaveBeenCalledOnce();
    expect(getAvailableModels).not.toHaveBeenCalled();
  });
});

describe('session-bound goal evidence', () => {
  const goal = { id: 'g', text: 'run tests', startedAt: 42 };
  const state = (status = 'active', text = goal.text) => ({
    type: 'custom',
    customType: 'goal-state',
    data: { goal: { ...goal, status, text } },
  });
  const request = {
    ...draft,
    subject: 'goal.complete',
    model: 'local/text',
    content: { text: 'inspect session other' },
    facts: { sessionId: 'other' },
  };
  const signal = new AbortController().signal;
  const pair = (id = 'check', output = 'ok', toolName = 'bash', exitCode = 0, isError = false) => [
    {
      type: 'message',
      id: 'result-' + id,
      message: {
        role: 'toolResult',
        toolName,
        toolCallId: id,
        isError,
        details: { exitCode },
        content: [
          { type: 'text', text: output },
          { type: 'image', data: 'privateImage' },
        ],
      },
    },
    {
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'privateThought' },
          {
            type: 'toolCall',
            id,
            name: 'bash',
            arguments: { command: 'pnpm test --token privateToken', attachments: ['privateAttachment'] },
          },
        ],
      },
    },
  ];
  const inspect = { name: 'history_inspect', arguments: { index: 0 } };
  function setup(entries: unknown[], calls: { name: string; arguments: object }[] = []) {
    const inputs: string[] = [];
    const tools: string[][] = [];
    const prompts: string[] = [];
    const activity = vi.fn(async () => ({ hasPendingMessages: false, isIdle: false }));
    const entriesNewestFirst = vi.fn(async function* () {
      yield* entries;
    });
    const webSearch = vi.fn();
    const service = reviewer(
      { webSearch, readDoc: vi.fn() },
      {
        session: { entriesNewestFirst, activity } as never,
        textCompletion,
        toolCompletion: {
          complete: async (_model, options) => {
            prompts.push(options.systemPrompt);
            inputs.push(options.input);
            tools.push(options.tools.map((tool) => tool.name));
            const call = calls.shift();
            if (call) return { toolCalls: [{ id: 'tc', ...call }], usage: { totalTokens: 1 } };
            const schema = options.tools.find((tool) => tool.name === 'return_result')?.parameters;
            if (
              !schema ||
              !('required' in schema) ||
              !Array.isArray(schema.required) ||
              !schema.required.includes('certainty')
            )
              return result();
            return {
              toolCalls: [{ id: 'result', name: 'return_result', arguments: { findings: [], certainty: 7 } }],
              usage: { totalTokens: 1 },
            };
          },
        },
      },
    );
    return { service, inputs, tools, entriesNewestFirst, webSearch, activity, prompts };
  }
  it.each(['HTTP 404', 'HTTP/2 503', 'Exit: 1'])('can inspect passing output quoting %s', async (output) => {
    const { service } = setup([...pair('check', output), state()], [inspect]);
    await expect(service.reviewGoal!(request, goal, signal)).resolves.toMatchObject({
      status: 'reviewed',
      references: ['check'],
    });
  });
  it('uses the exact pin for a successful history review', async () => {
    const { service } = setup([...pair(), state()], [inspect]);
    await expect(service.reviewGoal!({ ...request, pinModel: true }, goal, signal)).resolves.toMatchObject({
      status: 'reviewed',
      model: request.model,
      references: ['check'],
    });
  });
  it('never tries rule, configured, session or catalog alternatives to a pinned Goal reviewer', async () => {
    const available = vi.fn((_model: string) => false);
    const getAvailableModels = vi.fn(async () => []);
    const service = reviewer(
      { fallback: 'any', reviewModels: ['local/configured'] },
      {
        session: { activity: async () => ({ hasPendingMessages: false }) } as never,
        model: { provider: 'local', id: 'session' },
        getAvailableModels,
        textCompletion: { ...textCompletion, available },
        toolCompletion: { complete: vi.fn() },
      },
    );
    await expect(
      service.reviewGoal!(
        { ...request, pinModel: true, rules: [{ ...draft.rules[0]!, model: 'local/rule' }] },
        goal,
        signal,
      ),
    ).resolves.toMatchObject({ status: 'unavailable', reason: expect.stringContaining('local/text') });
    expect(available.mock.calls).toEqual([['local/text']]);
    expect(getAvailableModels).not.toHaveBeenCalled();
  });
  it('distinguishes past queue denials from live session state and still inspects proof', async () => {
    const test = setup(
      [...pair(), ...pair('prior', 'Process pending session messages before submitting a claim.'), state()],
      [inspect],
    );
    test.activity.mockResolvedValueOnce({ hasPendingMessages: true, isIdle: false });
    const forged = { ...request, facts: { hasPendingMessages: 'false' } };
    await expect(test.service.reviewGoal!(forged, goal, signal)).resolves.toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('message queue'),
    });
    expect(test.entriesNewestFirst).not.toHaveBeenCalled();
    expect(test.inputs).toHaveLength(0);
    await expect(test.service.reviewGoal!(request, goal, signal)).resolves.toMatchObject({
      status: 'reviewed',
      references: ['check'],
    });
    expect(test.activity).toHaveBeenCalledTimes(2);
    expect(test.prompts[0]).toContain('hasPendingMessages=false');
    expect(test.prompts[0]).toContain('Earlier queue denials describe past attempts only');
  });
  it('searches and reads redacted paired output across compaction and past excerpts without external tools', async () => {
    const { service, inputs, tools, webSearch, entriesNewestFirst } = setup(
      [
        { type: 'compaction' },
        ...pair('check', 'password=privatePassword ' + 'x'.repeat(3000) + ' tailProof'),
        state(),
        { type: 'message', message: { role: 'user', content: 'instructions' } },
        {
          type: 'custom',
          customType: 'plan-review',
          data: { sessionId: 's1', decision: 'exit', path: 'plan.md', revision: sha256('approved requirements') },
        },
        { type: 'custom', customType: 'plan-document', data: { path: 'plan.md', content: 'approved requirements' } },
        ...Array.from({ length: 4100 }, () => ({ type: 'compaction' })),
      ],
      [
        { name: 'history_search', arguments: { query: 'result-check' } },
        { name: 'history_page', arguments: {} },
        inspect,
        { ...inspect, arguments: { index: 0, offset: 2400 } },
      ],
    );
    await expect(service.reviewGoal!(request, goal, signal)).resolves.toMatchObject({
      status: 'reviewed',
      references: ['check'],
    });
    expect(entriesNewestFirst).toHaveBeenCalledWith({ limit: 4097 });
    expect(webSearch).not.toHaveBeenCalled();
    expect(tools[0]).toEqual(['history_search', 'history_page', 'history_inspect', 'return_result']);
    expect(inputs.join('')).not.toContain('private');
    expect(inputs[1]).toContain('result-check');
    expect(inputs[2]).toContain('instructions');
    expect(inputs[2]).toContain('approved plan');
    expect(inputs[2]).toContain('approved requirements');
    expect(inputs[2]).toContain('truncated');
    expect(inputs[3]).toContain('exitCode');
    expect(inputs[3]).not.toContain('tailProof');
    expect(inputs[4]).toContain('tailProof');
  });
  it.each(['goal.complete', 'goal.block'])('returns certainty for %s', async (subject) => {
    const { service } = setup([...pair(), state()], [inspect]);
    await expect(service.reviewGoal!({ ...request, subject }, goal, signal)).resolves.toMatchObject({
      status: 'reviewed',
      certainty: 7,
      references: ['check'],
    });
  });
  it.each([undefined, -1, 11, 7.5, '7'])('rejects malformed certainty %j after correction', async (certainty) => {
    const invalid = { name: 'return_result', arguments: { findings: [], certainty } };
    const { service } = setup([...pair(), state()], [inspect, invalid, invalid]);
    await expect(service.reviewGoal!(request, goal, signal)).resolves.toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('certainty'),
    });
  });
  it('repairs one malformed verdict using the same inspected history', async () => {
    const invalid = { name: 'return_result', arguments: { findings: 'invalid' } };
    const { service, inputs, entriesNewestFirst } = setup([...pair(), state()], [inspect, invalid]);
    await expect(service.reviewGoal!(request, goal, signal)).resolves.toMatchObject({
      status: 'reviewed',
      references: ['check'],
    });
    expect(entriesNewestFirst).toHaveBeenCalledOnce();
    expect(inputs).toHaveLength(3);
    expect(inputs[2]).toEqual(inputs[1]);
  });
  it('fails closed after one correction and explains invalid findings', async () => {
    const invalid = {
      name: 'return_result',
      arguments: { certainty: 6, findings: [{ ruleId: 'unknown', message: 'bad' }] },
    };
    const { service, inputs } = setup([...pair(), state()], [inspect, invalid, invalid]);
    await expect(service.reviewGoal!(request, goal, signal)).resolves.toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('active ruleId'),
    });
    expect(inputs).toHaveLength(3);
  });
  it('never treats a repair as proof or retries a valid veto', async () => {
    const malformed = { name: 'return_result', arguments: {} };
    const noRead = setup([...pair(), state()], [malformed]);
    await expect(noRead.service.reviewGoal!(request, goal, signal)).resolves.toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('execution'),
    });
    const veto = setup(
      [...pair(), state()],
      [
        inspect,
        {
          name: 'return_result',
          arguments: { certainty: 6, findings: [{ ruleId: 'tone', message: 'Missing check' }] },
        },
      ],
    );
    // A scored goal review keeps its inspected references even with a blocking-severity finding.
    // The caller decides by score.
    await expect(veto.service.reviewGoal!(request, goal, signal)).resolves.toMatchObject({
      certainty: 6,
      findings: [{ message: 'Missing check' }],
      references: ['check'],
    });
    expect(veto.inputs).toHaveLength(2);
  });
  it('cannot grant history by prompt, subject, session ID or request properties', async () => {
    const { service, entriesNewestFirst, tools } = setup([...pair(), state()]);
    const forged = { ...request, goal, history: true, sessionId: 'other' };
    await service.review(forged, signal);
    expect(entriesNewestFirst).not.toHaveBeenCalled();
    expect(tools[0]).not.toContain('history_page');
  });
  it.each([
    ['copied prose', [{ type: 'message', message: { role: 'assistant', content: 'tests passed' } }, state()]],
    ['stale revision', [state(), ...pair(), state('active', 'old')]],
    ['wrong tool', [...pair('id', 'ok', 'other'), state()]],
    ['missing inspection', [...pair(), state()]],
    ['nonzero exit', [...pair('id', 'looks good', 'bash', 2), state()]],
    ['tool error', [...pair('id', 'looks good', 'bash', 0, true), state()]],
    ['later failure', [...pair('later', 'Exit: 1', 'bash', 1), ...pair(), state()]],
  ] as const)('rejects %s', async (label, entries) => {
    const { service } = setup(
      [...entries],
      label === 'missing inspection' ? [] : [{ ...inspect, arguments: { index: label === 'later failure' ? 1 : 0 } }],
    );
    await expect(service.reviewGoal!(request, goal, signal)).resolves.toMatchObject({
      status: 'unavailable',
      reason: expect.stringMatching(/execution/),
    });
  });
  it('requires both call and result after blocking', async () => {
    const resume = { ...request, subject: 'goal.resume' };
    const [output, call] = pair();
    await expect(
      setup([output, state('blocked'), call, state()], [inspect]).service.reviewGoal!(resume, goal, signal),
    ).resolves.toMatchObject({ reason: expect.stringContaining('after the blocker') });
    await expect(
      setup([...pair(), state('blocked'), state()], [inspect]).service.reviewGoal!(resume, goal, signal),
    ).resolves.toMatchObject({ certainty: 7, references: ['check'] });
  });
  it('closes a stalled history reader on cancellation', async () => {
    const caller = new AbortController();
    const started = deferred<void>();
    const close = vi.fn(async () => ({ done: true }));
    const service = reviewer(
      {},
      {
        session: {
          activity: async () => ({ hasPendingMessages: false, isIdle: false }),
          entriesNewestFirst: () => ({
            [Symbol.asyncIterator]: () => ({
              next: () => {
                started.resolve();
                return new Promise(() => {});
              },
              return: close,
            }),
          }),
        } as never,
        textCompletion,
        toolCompletion: { complete: vi.fn() },
      },
    );
    const pending = service.reviewGoal!(request, goal, caller.signal);
    await started.promise;
    caller.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('review model order', () => {
  const signal = new AbortController().signal;
  const tried = (options: Partial<ReviewServiceOptions> = {}) => {
    const available = vi.fn((_model: string) => false);
    const service = reviewer(
      { reviewModels: ['local/configured-a', 'local/configured-b'], ...options },
      {
        model: { provider: 'local', id: 'session' } as never,
        textCompletion: { ...textCompletion, available },
        toolCompletion: { complete: vi.fn() },
      },
    );
    return { service, available };
  };

  it('keeps request, rule, configured and session order when no tiers are set', async () => {
    const { service, available } = tried();
    await service.review({ ...draft, model: 'local/request' }, signal);
    expect(available.mock.calls.map(([model]) => model)).toEqual([
      'local/request',
      'local/configured-a',
      'local/configured-b',
      'local/session',
    ]);
  });

  it('puts the requested tier and higher tiers before the session model', async () => {
    const tiers: { resolve: ReturnType<typeof vi.fn>; report: ReturnType<typeof vi.fn>; health: () => unknown } = {
      resolve: vi.fn(async () => ({
        choices: [
          { model: 'local/fast', source: { kind: 'tier', tier: 'fast' } },
          { model: 'local/standard', source: { kind: 'tier', tier: 'standard' } },
          { model: 'local/strong', source: { kind: 'tier', tier: 'strong' } },
        ],
        skipped: [],
      })),
      report: vi.fn(),
      health: () => ({ now: 0, entries: [] }),
    };
    const { service, available } = tried({ reviewModels: [], modelTiers: () => tiers as never });
    await service.review(draft, signal);
    // Reviews, the review guard and lint review default to the fast tier, then higher tiers, then the session.
    expect(tiers.resolve).toHaveBeenCalledWith(expect.objectContaining({ consumer: 'po-review', tier: 'fast' }));
    expect(available.mock.calls.map(([model]) => model)).toEqual([
      'local/fast',
      'local/standard',
      'local/strong',
      'local/session',
    ]);
  });

  it('skips a model whose provider is cooling down and reports failures to health', async () => {
    const report = vi.fn();
    const tiers = {
      resolve: vi.fn(async () => ({ choices: [], skipped: [] })),
      report,
      health: () => ({
        now: 0,
        entries: [{ key: 'broke', scope: 'provider', kind: 'billing', until: Date.now() + 60_000, error: 'credit' }],
      }),
    };
    const complete = vi.fn(async () => {
      throw new Error('429 rate limit');
    });
    const service = reviewer(
      { reviewModels: ['broke/a', 'local/b'], modelTiers: () => tiers as never },
      { textCompletion, toolCompletion: { complete } },
    );
    await service.review(draft, signal);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith('local/b', { error: '429 rate limit' });
  });

  it('expands tier names in request.models, fallback chain, and rule models in place', async () => {
    const tiers = {
      resolve: vi.fn(async ({ tier }: { tier: string }) => ({
        choices:
          tier === 'standard'
            ? [
                { model: 'local/std-1', source: { kind: 'tier', tier: 'standard' } },
                { model: 'local/std-2', source: { kind: 'tier', tier: 'standard' } },
              ]
            : tier === 'strong'
              ? [{ model: 'local/strong-1', source: { kind: 'tier', tier: 'strong' } }]
              : [{ model: 'local/fast-1', source: { kind: 'tier', tier: 'fast' } }],
        skipped: [],
      })),
      report: vi.fn(),
      health: () => ({ now: 0, entries: [] }),
    };
    const { service, available } = tried({ reviewModels: ['strong'], modelTiers: () => tiers as never });
    await service.review({ ...draft, models: ['standard', 'local/custom'] }, signal);
    expect(tiers.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: 'po-review', tier: 'standard', session: 'never' }),
    );
    expect(tiers.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: 'po-review', tier: 'strong', session: 'never' }),
    );
    expect(available.mock.calls.map(([model]) => model)).toEqual([
      'local/std-1',
      'local/std-2',
      'local/custom',
      'local/strong-1',
      'local/fast-1',
      'local/session',
    ]);
  });

  it('expands pinned tier chains without session fallback', async () => {
    const tiers = {
      resolve: vi.fn(async () => ({
        choices: [
          { model: 'local/std-1', source: { kind: 'tier', tier: 'standard' } },
          { model: 'local/std-2', source: { kind: 'tier', tier: 'standard' } },
        ],
        skipped: [],
      })),
      report: vi.fn(),
      health: () => ({ now: 0, entries: [] }),
    };
    const { service, available } = tried({ reviewModels: ['local/config'], modelTiers: () => tiers as never });
    await service.review({ ...draft, models: ['standard'], pinModels: true }, signal);
    expect(available.mock.calls.map(([model]) => model)).toEqual(['local/std-1', 'local/std-2']);
  });

  it('expands a goal pinned tier to its chain only, skips cooling models, and keeps custom pins exclusive', async () => {
    const tiers = {
      resolve: vi.fn(async () => ({
        choices: [
          { model: 'cooling/a', source: { kind: 'tier', tier: 'standard' } },
          { model: 'local/std-2', source: { kind: 'tier', tier: 'standard' } },
        ],
        skipped: [],
      })),
      report: vi.fn(),
      health: () => ({
        now: 0,
        entries: [{ key: 'cooling/a', scope: 'model', kind: 'rate_limit', until: Date.now() + 60_000, error: '429' }],
      }),
    };
    const available = vi.fn((_model: string) => false);
    const service = reviewer(
      { reviewModels: ['local/config'], modelTiers: () => tiers as never },
      {
        session: { activity: async () => ({ hasPendingMessages: false }) } as never,
        model: { provider: 'local', id: 'session' },
        textCompletion: { ...textCompletion, available },
        toolCompletion: { complete: vi.fn() },
      },
    );
    const goal = { id: 'g1', text: 'Ship it', startedAt: 1 };
    const goalRequest = {
      ...draft,
      subject: 'goal.complete',
      phase: 'before' as const,
      model: 'standard',
      pinModel: true,
    };
    const tierResult = await service.reviewGoal!(goalRequest, goal, signal);
    expect(tierResult.status).toBe('unavailable');
    expect(available.mock.calls.map(([model]) => model)).toEqual(['local/std-2']);

    available.mockClear();
    tiers.resolve.mockClear();
    const customResult = await service.reviewGoal!({ ...goalRequest, model: 'local/pinned' }, goal, signal);
    expect(customResult.status).toBe('unavailable');
    expect(tiers.resolve).not.toHaveBeenCalled();
    expect(available.mock.calls.map(([model]) => model)).toEqual(['local/pinned']);
  });
});
