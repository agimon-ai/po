import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import type { PoReviewService, ReviewResult } from '@agimon-ai/po-core/review';
import { describe, expect, it, vi } from 'vitest';

import { GoalError } from '../../src/dataTypes/goalErrors';
import { createGoal } from '../../src/models/stateMachine';
import { parseCompletionEvidence, parseCriteriaEvidence, parseCriterionIds } from '../../src/services/goalChecker';
import { runGoal } from '../../src/services/goalEffects';
import { failedCriteriaOf, reviewGoal } from '../../src/services/goalServer/review';

const goal = createGoal('Test the release', undefined, { id: 'goal', now: 1 });
const automatic = { enabled: true };
const promptService = createModelPromptService({
  layers: { read: async () => ({}), write: async () => undefined } as never,
  writable: true,
});
const testPrompts = () => promptService;
const claim = { summary: 'Verified', evidence: 'Tests passed' };
const approved: ReviewResult = {
  status: 'reviewed',
  policyReadable: true,
  policyRevision: 'revision',
  findings: [],
  references: ['inspected'],
  certainty: 9,
};
function reviewer(result = approved) {
  const reviewGoal = vi.fn<NonNullable<PoReviewService['reviewGoal']>>().mockResolvedValue(result);
  const service: PoReviewService = {
    sessionId: 'session',
    reviewGoal,
    review: vi.fn(),
    matchRules: async ({ rules, phase }) => ({
      status: 'loaded',
      policyReadable: true,
      policyRevision: 'revision',
      rendered: false,
      rules: (rules ?? []).map((rule) => ({ ...rule, phase, source: 'inline' })),
    }),
  };
  return { service, reviewGoal };
}

describe('goal review handoff', () => {
  it('sends a claim, not a record bundle, and uses inspected IDs rather than parsing optional hints', async () => {
    const test = reviewer();
    const decision = { ...claim, evidence: 'Tests passed [optional-hint]' };
    expect(await runGoal(reviewGoal(test.service, goal, decision, automatic, testPrompts))).toEqual({
      ok: true,
      score: 9,
      verdict: 'Score 9/10. Evidence supports the claim.',
      references: ['inspected'],
      prompt: {
        id: 'goal.complete',
        source: 'default',
        revision: expect.stringMatching(/^goal\.complete@1:default:/u),
      },
    });
    const [request, revision] = test.reviewGoal.mock.calls[0]!;
    expect(revision).toEqual({ id: 'goal', text: goal.text, startedAt: 1 });
    expect(JSON.parse(request.content.text)).toEqual({
      objective: goal.text,
      claim: claim.summary,
      evidence: decision.evidence,
    });
    expect(request.rules?.[0]?.prose).toContain('archival happens only after approval');
    expect(request.rules?.[0]?.prose).toContain('later failures');
    expect(test.service.review).not.toHaveBeenCalled();
  });
  it.each([claim, { reason: 'Need access', evidence: 'HTTP 403' }, { resume: true as const, evidence: 'HTTP 200' }])(
    'accepts only a score above 8 for %j',
    async (decision) => {
      for (const certainty of [0, 6, 8, 9, 10]) {
        const { service } = reviewer({ ...approved, certainty });
        const result = await runGoal(reviewGoal(service, goal, decision, automatic, testPrompts));
        if (certainty > 8) expect(result).toMatchObject({ ok: true, score: certainty });
        else
          expect(result).toMatchObject({
            ok: false,
            score: certainty,
            verdict: expect.stringContaining(`Score ${certainty}/10, accepted only above 8.`),
          });
      }
    },
  );
  it('requires a score to resume', async () => {
    const { service } = reviewer({ ...approved, certainty: undefined });
    const result = await runGoal(
      reviewGoal(service, goal, { resume: true, evidence: 'Access restored' }, automatic, testPrompts),
    );
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toHaveProperty('score');
  });
  it('decides by score, not finding severity, and returns the findings as the verdict', async () => {
    for (const [certainty, ok] of [
      [9, true],
      [8, false],
    ] as const) {
      const { service } = reviewer({
        ...approved,
        certainty,
        findings: [{ ruleId: 'org', severity: 'error', phase: 'before', message: 'Access check is thin.' }],
      });
      const match = service.matchRules;
      service.matchRules = async (input) => {
        const matched = await match(input);
        return {
          ...matched,
          rules: [
            ...matched.rules,
            { id: 'org', severity: 'error', phase: 'before', prose: 'Check access.', source: 'config' },
          ],
        };
      };
      expect(await runGoal(reviewGoal(service, goal, claim, automatic, testPrompts))).toMatchObject({
        ok,
        score: certainty,
        verdict: expect.stringContaining('Access check is thin.'),
      });
    }
  });
  it('redacts the blocker, claim and unavailable feedback', async () => {
    const test = reviewer({ ...approved, status: 'unavailable', reason: 'Unreadable history. password=private' });
    const blocked = {
      ...goal,
      status: 'blocked' as const,
      blocker: { reason: 'Need token=private', evidence: 'HTTP 403 Bearer private' },
    };
    const result = await runGoal(
      reviewGoal(test.service, blocked, { resume: true, evidence: 'HTTP 200 secret=private' }, automatic, testPrompts),
    );
    expect(result).toMatchObject({ ok: false, verdict: expect.stringContaining('Unreadable history') });
    expect(JSON.stringify(result)).not.toContain('private');
    const request = test.reviewGoal.mock.calls[0]![0];
    expect(request.content.text).toContain('HTTP 403');
    expect(request.content.text).not.toContain('private');
  });
  it.each([
    { certainty: undefined },
    { certainty: 7.5 },
    { certainty: 11 },
    { references: undefined },
    { references: [] },
    { references: [' '] },
    { policyRevision: 'changed' },
    { policyRevision: undefined },
  ])('rejects incomplete approval %j', async (overrides) => {
    const test = reviewer({ ...approved, ...overrides });
    expect(await runGoal(reviewGoal(test.service, goal, claim, automatic, testPrompts))).toMatchObject({ ok: false });
  });
  it('never falls back to ordinary review', async () => {
    const { service } = reviewer();
    delete service.reviewGoal;
    expect(await runGoal(reviewGoal(service, goal, claim, automatic, testPrompts))).toMatchObject({ ok: false });
    expect(service.review).not.toHaveBeenCalled();
  });
});

describe('Definition of Done review', () => {
  const dodGoal = createGoal('Ship CSV export', undefined, {
    id: 'goal',
    now: 1,
    criteria: [
      { id: 'c1', text: 'Tests pass' },
      { id: 'c2', text: 'Rows match' },
    ],
  });
  const coverage = [
    { id: 'c1', status: 'met' as const, evidence: '12 passed' },
    { id: 'c2', status: 'met' as const, evidence: '48 rows matched' },
  ];
  const finding = (message: string) => ({
    ruleId: 'goal.complete.evidence',
    severity: 'warn' as const,
    phase: 'before' as const,
    message,
  });

  it('sends the Definition of Done and per-criterion evidence to the reviewer', async () => {
    const test = reviewer();
    await runGoal(reviewGoal(test.service, dodGoal, { ...claim, criteria: coverage }, automatic, testPrompts));
    const [request] = test.reviewGoal.mock.calls[0]!;
    expect(JSON.parse(request.content.text)).toMatchObject({ definitionOfDone: dodGoal.criteria, criteria: coverage });
    expect(request.rules?.[0]?.prose).toContain('[unmet:ci]');
  });

  it('rejects a passing score that tags an unmet criterion', async () => {
    const { service } = reviewer({ ...approved, certainty: 9, findings: [finding('[unmet:c2] No row diff ran.')] });
    const result = await runGoal(
      reviewGoal(service, dodGoal, { ...claim, criteria: coverage }, automatic, testPrompts),
    );
    expect(result).toMatchObject({ ok: false, score: 9, failedCriteria: ['c2'] });
  });

  it('never treats a passing explanation as an unmet criterion', async () => {
    const { service } = reviewer({
      ...approved,
      certainty: 10,
      findings: [finding('c1 met: tests passed. c2 met: unmet rows were 0.')],
    });
    const result = await runGoal(
      reviewGoal(service, dodGoal, { ...claim, criteria: coverage }, automatic, testPrompts),
    );
    expect(result).toMatchObject({ ok: true, score: 10 });
    expect(failedCriteriaOf(['c2 [met]', 'unmet: c1', '[unmet:c3] and [unmet:c3]'])).toEqual(['c3']);
  });
});

describe('criteria coverage', () => {
  const criteria = [
    { id: 'c1', text: 'Tests pass' },
    { id: 'c2', text: 'Rows match' },
  ];
  const fail = (raw: unknown) => {
    try {
      parseCriteriaEvidence(raw, criteria);
    } catch (error) {
      return error as GoalError;
    }
    throw new Error('expected a failure');
  };
  it('requires every criterion exactly once with a coded failure', () => {
    expect(fail(undefined)).toMatchObject({ code: 'member/invalid_args' });
    expect(fail([{ id: 'c1', status: 'met', evidence: 'ok' }]).message).toContain('Missing criteria: c2.');
    expect(
      fail([
        { id: 'c1', status: 'met', evidence: 'ok' },
        { id: 'c1', status: 'met', evidence: 'ok' },
        { id: 'c9', status: 'met', evidence: 'ok' },
      ]).message,
    ).toMatch(/Missing criteria: c2\..*Unknown criteria: c9\..*Repeated criteria: c1\./u);
    const second = { id: 'c2', status: 'met', evidence: 'ok' };
    expect(fail([{ id: 'c1', status: 'done', evidence: 'ok' }, second]).code).toBe('member/invalid_args');
    expect(fail([{ id: 'c1', status: 'met', evidence: ' ' }, second]).message).toContain('c1 needs evidence');
    expect(
      parseCriteriaEvidence(
        [
          { id: 'c2', status: 'not_applicable', evidence: ' no rows ' },
          { id: 'c1', status: 'met', evidence: 'ok' },
        ],
        criteria,
      ),
    ).toEqual([
      { id: 'c1', status: 'met', evidence: 'ok' },
      { id: 'c2', status: 'not_applicable', evidence: 'no rows' },
    ]);
  });
  it('accepts quoted failures but rejects missing or oversized completion evidence', () => {
    const summary = 'Resolved the earlier “tests still fail” report.';
    expect(parseCompletionEvidence(summary, ' Passed ')).toEqual({ summary, evidence: 'Passed' });
    for (const invalid of [null, ' ', 'x'.repeat(4001)]) {
      expect(() => parseCompletionEvidence(invalid, 'ok')).toThrow(GoalError);
      expect(() => parseCompletionEvidence(summary, invalid)).toThrow(GoalError);
    }
  });

  it('rejects criteria on a goal without a Definition of Done and validates criterion IDs', () => {
    expect(parseCriteriaEvidence(undefined)).toBeUndefined();
    expect(() => parseCriteriaEvidence([{ id: 'c1', status: 'met', evidence: 'ok' }])).toThrow(GoalError);
    expect(parseCriterionIds(['c2'], 'blockedCriteria', criteria)).toEqual(['c2']);
    expect(() => parseCriterionIds(['c2', 'c2'], 'blockedCriteria', criteria)).toThrow('distinct');
    expect(() => parseCriterionIds(['c1'], 'blockedCriteria')).toThrow('no Definition of Done');
    expect(() => parseCompletionEvidence('', 'x')).toThrow(GoalError);
  });
});
