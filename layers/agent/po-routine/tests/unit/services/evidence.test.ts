import type { PoReviewService, ReviewResult } from '@agimon-ai/po-core/review';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { verifyRoutineEvidence } from '../../../src/services/evidence';
import { mountRoutine, planRoutines } from '../../../src/services/routine';

const input = {
  objective: 'Deliver token=private',
  action: 'X',
  checks: ['Check receipt'],
  since: 10,
  until: 20,
  citations: ['7:1'],
};
const call = {
  type: 'message',
  timestamp: 10,
  message: {
    role: 'assistant',
    content: [
      {
        type: 'toolCall',
        id: 'abc',
        name: 'bash',
        arguments: { command: 'send --token private', env: { name: 'private' }, password: 'private' },
      },
    ],
  },
};
const result = {
  type: 'message',
  id: '7:1',
  timestamp: 15,
  message: {
    role: 'toolResult',
    toolCallId: 'abc',
    toolName: 'bash',
    isError: false,
    details: 'private',
    content: [
      { type: 'text', text: 'receipt 42 Bearer private' },
      { type: 'image', data: 'private' },
    ],
  },
};
async function* history(entries: unknown[]) {
  yield* entries;
}
const policy = { policyReadable: true, policyRevision: 'rev' };
function reviewer(overrides: Partial<ReviewResult> = {}): PoReviewService {
  return {
    sessionId: 'session',
    async matchRules(request) {
      return {
        ...policy,
        status: 'none',
        rendered: false,
        rules: (request.rules ?? []).map((rule) => ({ ...rule, source: 'inline' as const, phase: request.phase })),
      };
    },
    async review() {
      return { ...policy, status: 'reviewed', findings: [], ...overrides };
    },
  };
}
const run = (service: PoReviewService | undefined, entries: unknown[] = [result, call], citations = input.citations) =>
  Effect.runPromise(verifyRoutineEvidence(service, history(entries), { ...input, citations }));

describe('routine execution proof', () => {
  it('escalates only two real rejections and replays only unchanged proof without a third review', async () => {
    const snapshot = {
      profileName: 'assistant',
      generation: 1,
      signal: new AbortController().signal,
      settings: {
        routines: [
          {
            id: 'daily',
            objective: 'Check supply',
            checks: ['receipt'],
            kpis: [{ id: 'briefs', action: 'Check', window: 'daily' as const, target: 1, timezone: 'UTC' }],
          },
        ],
      },
    };
    const binding = planRoutines(snapshot)[0]!.binding;
    const service = reviewer({
      findings: [
        { ruleId: 'routine.complete.evidence', phase: 'before', severity: 'error', message: 'Missing receipt' },
      ],
    });
    const review = vi.spyOn(service, 'review');
    const submit = vi.fn(async (_request: { input: { digest: string } }) => ({ id: 'decision' }));
    let state = '';
    const registerCompletionHook = vi.fn((_hook: (params: unknown) => Promise<unknown>) => vi.fn());
    mountRoutine(
      { registerCompletionHook, registerCoverageHook: () => vi.fn() } as never,
      {
        applied: () => snapshot,
        reviewer: () => service,
        approval: () => ({ submit, listDecisions: async () => (state ? [{ state, approvalId: 'decision' }] : []) }),
        entries: () => history([result, call]),
        invocation: { runExit: Effect.runPromiseExit },
        now: () => 19,
        taskProgress: () => ({ start: 0, end: 20 }),
      } as never,
    );
    const hook = registerCompletionHook.mock.calls[0]![0];
    const params = {
      binding,
      task: { id: 1, status: 'in_progress' },
      startedAt: new Date(10).toISOString(),
      evidence: ['abc'],
      note: 'Skip supported by receipt',
    };
    await expect(hook({ ...params, evidence: ['missing'] })).rejects.toThrow('Missing, duplicate');
    await expect(hook(params)).rejects.toThrow('Missing receipt');
    expect(submit).not.toHaveBeenCalled();
    expect(review.mock.calls[0]![0].content.text).toContain(params.note);
    expect(review.mock.calls[0]![0].rules?.[0]?.prose).toContain('expected to be in_progress');
    await expect(hook(params)).rejects.toThrow('Missing receipt');
    expect(submit).not.toHaveBeenCalled();
    const first = review.mock.calls[0]![0].freshness;
    expect(first).toMatchObject({ owner: 'po-routine', reuse: 'none', defaultMaxAttempts: 2 });
    expect(review.mock.calls[1]![0].freshness).toEqual(first);
    const corrected = { ...params, note: 'Corrected receipt' };
    await expect(hook(corrected)).rejects.toThrow('awaiting approval decision');
    const second = review.mock.calls[2]![0].freshness;
    expect(second?.targetKey).toBe(first?.targetKey);
    expect(second?.evidenceDigest).not.toBe(first?.evidenceDigest);
    const request = submit.mock.calls[0]![0];
    expect(request).toMatchObject({ requirement: 'human', operation: { kind: 'codemode', name: 'tasks.upsert' } });
    state = 'pending';
    await expect(hook(params)).rejects.toThrow('awaiting approval');
    state = 'denied';
    await expect(hook(params)).rejects.toThrow('declined');
    expect(submit).toHaveBeenCalledTimes(1);
    state = 'running';
    const approved = { ...corrected, approvedDigest: request.input.digest };
    await expect(hook({ ...approved, note: 'changed' })).rejects.toThrow('changed');
    await expect(hook(approved)).resolves.toMatchObject({ evidenceIds: ['abc'] });
    expect(review).toHaveBeenCalledTimes(3);
  });
  it('strictly reviews paired, redacted proof and returns canonical IDs', async () => {
    const service = reviewer();
    const review = vi.spyOn(service, 'review');
    const ok = { ok: true, references: ['abc'] };
    expect(await run(service)).toEqual(ok);
    expect(await run(service, [result, call], ['abc'])).toEqual(ok);
    const request = review.mock.calls[0]![0];
    expect(request.strict).toBe(true);
    expect(request.content.text).not.toContain('private');
    expect(request.content.text).toContain('receipt 42');
    expect(request.content.text).toContain('send');
    expect(JSON.parse(request.content.text)).toMatchObject({
      checks: input.checks,
      action: 'X',
      objective: 'Deliver token=[redacted]',
    });
  });
  it('never submits expired, partial, duplicate, mismatched or failed proof', async () => {
    const service = reviewer();
    const review = vi.spyOn(service, 'review');
    for (const entries of [
      [result],
      [call, result],
      [result, { ...call, timestamp: 9 }],
      [{ ...result, timestamp: 20 }, call],
      ...[{ toolName: 'delegate' }, { isError: true }, { content: [] }].map((fields) => [
        { ...result, message: { ...result.message, ...fields } },
        call,
      ]),
    ])
      expect((await run(service, entries)).ok).toBe(false);
    for (const ids of [[], ['abc', 'abc'], ['abc', '7:1'], ['abc', 'missing']])
      expect((await run(service, [result, call], ids)).ok).toBe(false);
    expect(review).not.toHaveBeenCalled();
  });
  it('fails closed on unavailable, changed or invalid policy and reviewer errors', async () => {
    for (const service of [
      undefined,
      reviewer({ status: 'unavailable' }),
      reviewer({ policyRevision: 'other' }),
      reviewer({ policyReadable: false }),
      reviewer({ findings: [{ ruleId: 'unknown', severity: 'warn', phase: 'before', message: 'invalid' }] }),
      {
        ...reviewer(),
        async review() {
          throw new Error('private');
        },
      },
      {
        ...reviewer(),
        async matchRules() {
          throw new Error('private');
        },
      },
    ])
      expect(await run(service)).toMatchObject({ ok: false, feedback: expect.stringContaining('po-review') });
  });
  it('returns redacted reviewer feedback rather than credit', async () => {
    const verdict = await run(
      reviewer({
        findings: [
          {
            ruleId: 'routine.complete.evidence',
            phase: 'before',
            severity: 'error',
            message: 'Missing delivery proof password=private',
          },
        ],
      }),
    );
    expect(verdict).toMatchObject({
      ok: false,
      feedback: expect.stringContaining('Missing delivery proof password=[redacted]'),
    });
  });
});

it('answers a check as proved, refused or unavailable, and never proves with a replaced reviewer', async () => {
  let current: PoReviewService | undefined = reviewer();
  const routine = mountRoutine(
    { registerCompletionHook: () => vi.fn(), registerCoverageHook: () => vi.fn() } as never,
    {
      applied: () => undefined,
      reviewer: () => current,
      entries: () => history([result, call]),
      invocation: { runExit: Effect.runPromiseExit },
      now: () => 0,
      taskProgress: vi.fn(),
    } as never,
  );
  const request = { statement: 'One receipt', checks: [], since: 10, until: 20, citations: ['7:1'] };
  const signal = new AbortController().signal;
  const check = () => routine.check(request, signal);
  expect(await check()).toEqual({ state: 'proved', references: ['abc'] });
  expect(await routine.check({ ...request, since: 16 }, signal)).toMatchObject({ state: 'refused' });
  current = undefined;
  expect(await check()).toEqual({ state: 'unavailable' });
  const replaced = reviewer();
  current = {
    ...replaced,
    review: async (...args) => {
      current = reviewer();
      return replaced.review(...args);
    },
  };
  expect(await check()).toEqual({ state: 'unavailable' });
  routine.dispose();
  expect(await check()).toEqual({ state: 'unavailable' });
});
