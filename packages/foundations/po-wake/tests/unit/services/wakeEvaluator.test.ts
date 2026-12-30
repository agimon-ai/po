import type {
  EphemeralFork,
  ForkContinuation,
  ForkIdleState,
  ForkResult,
  ParentContextCursor,
} from '@agimon-ai/po-core/childSession';
import { describe, expect, it } from 'vitest';

import {
  WAKE_DECISION_MAX_ACTION_CHARS,
  WAKE_DECISION_MAX_THOUGHT_CHARS,
  buildWakeInitiativeDetails,
  normalizeNextWakeMs,
  parseWakeDecision,
  resolveAdaptiveWakeBounds,
  validateWakeDecision,
  validateWakeInitiativeDetails,
} from '../../../src/schemas/wakeDecision';
import {
  WAKE_EVALUATOR_DEFAULT_MAX_IDLE_STEERS,
  WAKE_EVALUATOR_DEFAULT_MAX_TURNS,
  buildWakeEvaluationPrompt,
  evaluateWake,
} from '../../../src/services/wakeEvaluator';
import type { WakeEvaluationPromptInput } from '../../../src/services/wakeEvaluator/type';

const basePrompt = (overrides?: Partial<WakeEvaluationPromptInput>): WakeEvaluationPromptInput => ({
  slot: 'reminder',
  now: Date.UTC(2026, 11, 20, 21, 0, 0),
  timeZone: 'Australia/Sydney',
  periodMs: 3_600_000,
  maxTurns: WAKE_EVALUATOR_DEFAULT_MAX_TURNS,
  timeoutMs: 120_000,
  ...overrides,
});

const DEFAULT_FORK_AT = 10 as ParentContextCursor;

interface FakeForkStep {
  readonly assistantText?: string;
  readonly turnCount: number;
  readonly maxTurns?: number;
  readonly idleCount?: number;
  readonly elapsedMs?: number;
  readonly remainingMs?: number;
  readonly latestEntryId?: ParentContextCursor;
  readonly stopReason?: string;
  readonly errorMessage?: string;
}

interface FakeForkScript {
  readonly forkAt?: ParentContextCursor;
  readonly steps: readonly FakeForkStep[];
}

function createFakeFork(script: FakeForkScript) {
  const forkAt = script.forkAt ?? DEFAULT_FORK_AT;
  const continuations: ForkContinuation<unknown>[] = [];
  const prompts: string[] = [];
  let disposed = false;
  let aborted = false;

  const fork: EphemeralFork = {
    forkAt,
    async run<T>(
      prompt: string,
      onIdle: (state: ForkIdleState) => Promise<ForkContinuation<T>>,
    ): Promise<ForkResult<T>> {
      prompts.push(prompt);
      let lastTurns = 0;
      let idleCount = 0;
      for (const step of script.steps) {
        idleCount += 1;
        lastTurns = step.turnCount;
        const maxTurns = step.maxTurns ?? WAKE_EVALUATOR_DEFAULT_MAX_TURNS;
        const state: ForkIdleState = {
          assistantText: step.assistantText,
          turnCount: step.turnCount,
          idleCount: step.idleCount ?? idleCount,
          elapsedMs: step.elapsedMs ?? 100,
          remainingTurns: Math.max(0, maxTurns - step.turnCount),
          remainingMs: step.remainingMs ?? 119_900,
          latestEntryId: step.latestEntryId,
          stopReason: step.stopReason,
          errorMessage: step.errorMessage,
        };
        const continuation = await onIdle(state);
        continuations.push(continuation);
        if (continuation.kind === 'complete') {
          return {
            status: 'completed',
            value: continuation.value,
            forkAt,
            turnCount: lastTurns,
            elapsedMs: state.elapsedMs,
            ...(step.assistantText === undefined ? {} : { assistantText: step.assistantText }),
          };
        }
        if (continuation.kind === 'discard') {
          if (continuation.reason === 'provider_error') {
            return {
              status: 'error',
              reason: continuation.reason,
              forkAt,
              turnCount: lastTurns,
              elapsedMs: state.elapsedMs,
            };
          }
          if (continuation.reason === 'aborted') {
            return {
              status: 'aborted',
              reason: continuation.reason,
              forkAt,
              turnCount: lastTurns,
              elapsedMs: state.elapsedMs,
            };
          }
          if (continuation.reason === 'timeout') {
            return {
              status: 'timeout',
              reason: continuation.reason,
              forkAt,
              turnCount: lastTurns,
              elapsedMs: state.elapsedMs,
            };
          }
          return {
            status: 'discarded',
            reason: continuation.reason,
            forkAt,
            turnCount: lastTurns,
            elapsedMs: state.elapsedMs,
          };
        }
      }
      return { status: 'turn_limit', reason: 'turn_budget_exhausted', forkAt, turnCount: lastTurns, elapsedMs: 100 };
    },
    async steer() {},
    async followUp() {},
    async abort() {
      aborted = true;
    },
    async dispose() {
      disposed = true;
    },
  };

  return { fork, continuations, prompts, isDisposed: () => disposed, isAborted: () => aborted };
}

describe('parseWakeDecision', () => {
  it.each([
    {
      name: 'negative decision',
      raw: '{"shouldAct":false,"action":null}',
      expected: { shouldAct: false, action: null },
    },
    {
      name: 'negative decision with surrounding JSON whitespace',
      raw: '  \n {"shouldAct": false, "action": null} \t ',
      expected: { shouldAct: false, action: null },
    },
    {
      name: 'positive decision without thought',
      raw: '{"shouldAct":true,"action":"Check the failing nightly CI run."}',
      expected: { shouldAct: true, action: 'Check the failing nightly CI run.' },
    },
    {
      name: 'positive decision trims action and thought',
      raw: '{"shouldAct":true,"action":"  Follow up on PR #42  ","thought":"  Checking in on PR #42  "}',
      expected: { shouldAct: true, action: 'Follow up on PR #42', thought: 'Checking in on PR #42' },
    },
    {
      name: 'positive decision at exact max lengths after trim',
      raw: JSON.stringify({
        shouldAct: true,
        action: ` ${'a'.repeat(WAKE_DECISION_MAX_ACTION_CHARS)} `,
        thought: ` ${'t'.repeat(WAKE_DECISION_MAX_THOUGHT_CHARS)} `,
      }),
      expected: {
        shouldAct: true,
        action: 'a'.repeat(WAKE_DECISION_MAX_ACTION_CHARS),
        thought: 't'.repeat(WAKE_DECISION_MAX_THOUGHT_CHARS),
      },
    },
    {
      name: 'positive decision at exact min lengths',
      raw: '{"shouldAct":true,"action":"x","thought":"y"}',
      expected: { shouldAct: true, action: 'x', thought: 'y' },
    },
  ])('accepts valid $name', ({ raw, expected }) => {
    const result = parseWakeDecision(raw);
    expect(result).toEqual({ ok: true, value: expected });
  });

  it.each([
    { name: 'empty string', raw: '' },
    { name: 'whitespace only', raw: '   \n\t ' },
    { name: 'markdown json fence', raw: '```json\n{"shouldAct":false,"action":null}\n```' },
    { name: 'markdown plain fence', raw: '```\n{"shouldAct":false,"action":null}\n```' },
    { name: 'leading prose wrapper', raw: 'Here is my decision: {"shouldAct":false,"action":null}' },
    { name: 'trailing prose wrapper', raw: '{"shouldAct":false,"action":null} Done.' },
    { name: 'json array', raw: '[{"shouldAct":false,"action":null}]' },
    { name: 'json null', raw: 'null' },
    { name: 'json boolean', raw: 'true' },
    { name: 'json string', raw: '"shouldAct"' },
    { name: 'shouldAct coerced from string', raw: '{"shouldAct":"false","action":null}' },
    { name: 'shouldAct coerced from number', raw: '{"shouldAct":1,"action":"do work"}' },
    { name: 'negative branch with string action', raw: '{"shouldAct":false,"action":"do work"}' },
    { name: 'negative branch missing action', raw: '{"shouldAct":false}' },
    { name: 'negative branch with thought', raw: '{"shouldAct":false,"action":null,"thought":"quiet"}' },
    { name: 'negative branch with extra key', raw: '{"shouldAct":false,"action":null,"extra":1}' },
    { name: 'positive branch with null action', raw: '{"shouldAct":true,"action":null}' },
    { name: 'positive branch with empty action', raw: '{"shouldAct":true,"action":""}' },
    { name: 'positive branch with whitespace action', raw: '{"shouldAct":true,"action":"   "}' },
    {
      name: 'positive branch with overlong action',
      raw: JSON.stringify({ shouldAct: true, action: 'a'.repeat(WAKE_DECISION_MAX_ACTION_CHARS + 1) }),
    },
    { name: 'positive branch with empty thought', raw: '{"shouldAct":true,"action":"ok","thought":""}' },
    { name: 'positive branch with whitespace thought', raw: '{"shouldAct":true,"action":"ok","thought":"   "}' },
    {
      name: 'positive branch with overlong thought',
      raw: JSON.stringify({
        shouldAct: true,
        action: 'ok',
        thought: 't'.repeat(WAKE_DECISION_MAX_THOUGHT_CHARS + 1),
      }),
    },
    { name: 'positive branch with non-string thought', raw: '{"shouldAct":true,"action":"ok","thought":null}' },
    { name: 'positive branch with extra key', raw: '{"shouldAct":true,"action":"ok","reason":"secret"}' },
  ])('rejects invalid $name without echoing untrusted values', ({ raw }) => {
    const result = parseWakeDecision(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.length).toBeGreaterThan(0);
      expect(result.error).not.toContain('do work');
      expect(result.error).not.toContain('secret');
    }
  });

  it('rejects explicit undefined thought property on direct object validation', () => {
    const result = validateWakeDecision({ shouldAct: true, action: 'ok', thought: undefined });
    expect(result.ok).toBe(false);
  });
});

describe('wakeInitiativeDetails', () => {
  it('builds and validates initiative details from positive decision', () => {
    const details = buildWakeInitiativeDetails(
      'self',
      { shouldAct: true, action: 'Internal recommendation', thought: 'Following up on your scheduled check.' },
      'agent',
    );
    expect(details).toEqual({
      kind: 'wake',
      slot: 'self',
      origin: 'agent',
      thought: 'Following up on your scheduled check.',
    });
    expect(validateWakeInitiativeDetails(details)).toEqual({ ok: true, value: details });
  });

  it('omits origin and thought when absent', () => {
    const details = buildWakeInitiativeDetails('routine', { shouldAct: true, action: 'Run standing check' });
    expect(details).toEqual({ kind: 'wake', slot: 'routine' });
    expect(validateWakeInitiativeDetails(details)).toEqual({ ok: true, value: details });
  });

  it('rejects invalid initiative payloads', () => {
    expect(validateWakeInitiativeDetails({ kind: 'other', slot: 'reminder' }).ok).toBe(false);
    expect(validateWakeInitiativeDetails({ kind: 'wake', slot: 'unknown' }).ok).toBe(false);
    expect(validateWakeInitiativeDetails({ kind: 'wake', slot: 'self', origin: 'user' }).ok).toBe(false);
    expect(validateWakeInitiativeDetails({ kind: 'wake', slot: 'reminder', extra: true }).ok).toBe(false);
    expect(
      validateWakeInitiativeDetails({
        kind: 'wake',
        slot: 'reminder',
        thought: 'x'.repeat(WAKE_DECISION_MAX_THOUGHT_CHARS + 1),
      }).ok,
    ).toBe(false);
  });
});

describe('buildWakeEvaluationPrompt', () => {
  it('includes timing, untrusted data framing, how to decide, and context sections', () => {
    const prompt = buildWakeEvaluationPrompt(
      basePrompt({
        slot: 'self',
        origin: 'agent',
        selfPrompt: 'Check whether the deploy finished cleanly.',
        records: [{ source: 'po-routine', title: 'Daily digest', covers: false, due: true, line: 'Overdue by 10m' }],
        guidance: ['Verify current workspace status first.'],
        setups: [{ source: 'po-calendar', key: 'cal-1', lines: ['Calendar connected.'] }],
      }),
    );

    expect(prompt).toContain('Slot: self');
    expect(prompt).toContain('UNTRUSTED DATA');
    expect(prompt).toContain('shouldAct: false');
    expect(prompt).toContain('Check whether the deploy finished cleanly.');
    expect(prompt).toContain('[po-routine] Daily digest (due)');
    expect(prompt).toContain('Verify current workspace status first.');
    expect(prompt).toContain('[po-calendar] key=cal-1');
    expect(prompt).toContain('NEVER raw private reasoning or chain-of-thought');
  });
});

describe('evaluateWake', () => {
  it('returns no-op on valid negative decision tagged with forkAt cursor', async () => {
    const fake = createFakeFork({
      steps: [{ assistantText: '{"shouldAct":false,"action":null}', turnCount: 2 }],
    });

    const outcome = await evaluateWake({ runId: 'r1', fork: fake.fork, prompt: basePrompt() });
    expect(outcome).toEqual({
      status: 'no-op',
      decision: { shouldAct: false, action: null, nextWakeMs: 3_600_000 },
      forkAt: DEFAULT_FORK_AT,
      syncedCursor: DEFAULT_FORK_AT,
      turnsUsed: 2,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
  });

  it('returns act on valid positive decision tagged with forkAt cursor', async () => {
    const fake = createFakeFork({
      steps: [
        {
          assistantText:
            '{"shouldAct":true,"action":"  Inspect build failure  ","thought":"  Checking a build issue  "}',
          turnCount: 3,
        },
      ],
    });

    const outcome = await evaluateWake({ runId: 'r2', fork: fake.fork, prompt: basePrompt() });
    expect(outcome).toEqual({
      status: 'act',
      decision: {
        shouldAct: true,
        action: 'Inspect build failure',
        thought: 'Checking a build issue',
        nextWakeMs: 3_600_000,
      },
      forkAt: DEFAULT_FORK_AT,
      syncedCursor: DEFAULT_FORK_AT,
      turnsUsed: 3,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
  });

  it('ignores empty and tool-only turns without consuming schema corrections', async () => {
    const fake = createFakeFork({
      steps: [
        { assistantText: undefined, turnCount: 0 },
        { assistantText: '   ', turnCount: 1 },
        { assistantText: '{"shouldAct":false,"action":null}', turnCount: 2 },
      ],
    });

    const outcome = await evaluateWake({ runId: 'r3', fork: fake.fork, prompt: basePrompt() });
    expect(outcome).toEqual({
      status: 'no-op',
      decision: { shouldAct: false, action: null, nextWakeMs: 3_600_000 },
      forkAt: DEFAULT_FORK_AT,
      syncedCursor: DEFAULT_FORK_AT,
      turnsUsed: 2,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
    expect(fake.continuations[0]?.kind).toBe('followUp');
    expect(fake.continuations[1]?.kind).toBe('followUp');
    expect(fake.continuations[2]?.kind).toBe('complete');
  });

  it('repairs invalid JSON within maxIdleSteers using deterministic requestIds without echoing untrusted output', async () => {
    const fake = createFakeFork({
      steps: [
        { assistantText: 'Here is SECRET_UNTRUSTED_TEXT: {"shouldAct":false,"action":null}', turnCount: 1 },
        { assistantText: '{"shouldAct":true,"action":"Retry worked","thought":"Checking status"}', turnCount: 2 },
      ],
    });

    const outcome = await evaluateWake({ runId: 'r4', fork: fake.fork, prompt: basePrompt() });
    expect(outcome).toEqual({
      status: 'act',
      decision: { shouldAct: true, action: 'Retry worked', thought: 'Checking status', nextWakeMs: 3_600_000 },
      forkAt: DEFAULT_FORK_AT,
      syncedCursor: DEFAULT_FORK_AT,
      turnsUsed: 2,
      schemaCorrections: 1,
      wrapUpSent: false,
    });
    const firstContinuation = fake.continuations[0];
    expect(firstContinuation?.kind).toBe('followUp');
    if (firstContinuation?.kind === 'followUp') {
      expect(firstContinuation.requestId).toBe('wake-eval-schema:r4:1');
      expect(firstContinuation.text).not.toContain('SECRET_UNTRUSTED_TEXT');
      expect(firstContinuation.text).toContain('Validation error:');
    }
  });

  it('discards silently as invalid_schema after exhausting maxIdleSteers corrections', async () => {
    const fake = createFakeFork({
      steps: [
        { assistantText: 'bad 1', turnCount: 1 },
        { assistantText: 'bad 2', turnCount: 2 },
        { assistantText: 'bad 3', turnCount: 3 },
        { assistantText: 'bad 4', turnCount: 4 },
      ],
    });

    const outcome = await evaluateWake({
      runId: 'r5',
      fork: fake.fork,
      prompt: basePrompt(),
      maxIdleSteers: WAKE_EVALUATOR_DEFAULT_MAX_IDLE_STEERS,
    });
    expect(outcome).toEqual({
      status: 'discarded',
      reason: 'invalid_schema',
      forkAt: DEFAULT_FORK_AT,
      turnsUsed: 4,
      schemaCorrections: 3,
      wrapUpSent: false,
    });
    expect(fake.continuations.slice(0, 3).map((c) => (c.kind === 'followUp' ? c.requestId : null))).toEqual([
      'wake-eval-schema:r5:1',
      'wake-eval-schema:r5:2',
      'wake-eval-schema:r5:3',
    ]);
    expect(fake.continuations[3]).toEqual({ kind: 'discard', reason: 'invalid_schema' });
  });

  it('sends one wrap-up steer at maxTurns - 1 when no valid decision has been emitted yet', async () => {
    const fake = createFakeFork({
      steps: [
        { assistantText: undefined, turnCount: 4, maxTurns: 5 },
        { assistantText: '{"shouldAct":false,"action":null}', turnCount: 5, maxTurns: 5 },
      ],
    });

    const outcome = await evaluateWake({
      runId: 'r6',
      fork: fake.fork,
      prompt: basePrompt({ maxTurns: 5 }),
    });
    expect(outcome).toEqual({
      status: 'no-op',
      decision: { shouldAct: false, action: null, nextWakeMs: 3_600_000 },
      forkAt: DEFAULT_FORK_AT,
      syncedCursor: DEFAULT_FORK_AT,
      turnsUsed: 5,
      schemaCorrections: 0,
      wrapUpSent: true,
    });
    expect(fake.continuations[0]).toMatchObject({
      kind: 'followUp',
      requestId: 'wake-eval-wrapup:r6',
    });
  });

  it('accepts valid decision at maxTurns - 1 without sending a wrap-up steer', async () => {
    const fake = createFakeFork({
      steps: [{ assistantText: '{"shouldAct":false,"action":null}', turnCount: 4, maxTurns: 5 }],
    });

    const outcome = await evaluateWake({
      runId: 'r7',
      fork: fake.fork,
      prompt: basePrompt({ maxTurns: 5 }),
    });
    expect(outcome).toEqual({
      status: 'no-op',
      decision: { shouldAct: false, action: null, nextWakeMs: 3_600_000 },
      forkAt: DEFAULT_FORK_AT,
      syncedCursor: DEFAULT_FORK_AT,
      turnsUsed: 4,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
  });

  it.each([
    { name: 'provider error stopReason', step: { stopReason: 'error', turnCount: 1 }, reason: 'provider_error' },
    { name: 'provider errorMessage', step: { errorMessage: 'boom', turnCount: 1 }, reason: 'provider_error' },
    { name: 'abort stopReason', step: { stopReason: 'aborted', turnCount: 1 }, reason: 'aborted' },
    { name: 'expired remainingMs', step: { remainingMs: 0, turnCount: 1 }, reason: 'timeout' },
  ])('discards immediately on $name with zero schema corrections', async ({ step, reason }) => {
    const fake = createFakeFork({ steps: [step] });
    const outcome = await evaluateWake({ runId: 'r8', fork: fake.fork, prompt: basePrompt() });
    expect(outcome).toEqual({
      status: 'discarded',
      reason,
      forkAt: DEFAULT_FORK_AT,
      turnsUsed: 1,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
    expect(fake.continuations).toEqual([{ kind: 'discard', reason }]);
  });

  it('discards immediately when isAllowed returns false', async () => {
    const fake = createFakeFork({
      steps: [{ assistantText: '{"shouldAct":true,"action":"Should not be accepted"}', turnCount: 1 }],
    });
    const outcome = await evaluateWake({
      runId: 'r9',
      fork: fake.fork,
      prompt: basePrompt(),
      isAllowed: async () => false,
    });
    expect(outcome).toEqual({
      status: 'discarded',
      reason: 'revoked',
      forkAt: DEFAULT_FORK_AT,
      turnsUsed: 1,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
  });

  it('aborts before invoking fork when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fake = createFakeFork({ steps: [] });

    const outcome = await evaluateWake({
      runId: 'r10',
      fork: fake.fork,
      prompt: basePrompt(),
      signal: controller.signal,
    });
    expect(outcome).toEqual({
      status: 'discarded',
      reason: 'aborted',
      forkAt: DEFAULT_FORK_AT,
      turnsUsed: 0,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
    expect(fake.prompts).toHaveLength(0);
  });

  it('routes validated decisions through beforeAccept and propagates syncedCursor', async () => {
    const verifiedCursor = 17 as ParentContextCursor;
    let calls = 0;
    const fake = createFakeFork({
      steps: [
        { assistantText: '{"shouldAct":true,"action":"Initial action"}', turnCount: 1 },
        { assistantText: '{"shouldAct":false,"action":null}', turnCount: 2 },
      ],
    });

    const outcome = await evaluateWake({
      runId: 'r11',
      fork: fake.fork,
      prompt: basePrompt(),
      beforeAccept: async () => {
        calls += 1;
        if (calls === 1) {
          return { kind: 'followUp', requestId: 'wake-eval-refresh:r11:1', text: 'unseen delta' };
        }
        return { kind: 'proceed', syncedCursor: verifiedCursor };
      },
    });
    expect(outcome).toEqual({
      status: 'no-op',
      decision: { shouldAct: false, action: null, nextWakeMs: 3_600_000 },
      forkAt: DEFAULT_FORK_AT,
      syncedCursor: verifiedCursor,
      turnsUsed: 2,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
    expect(fake.continuations[0]).toEqual({
      kind: 'followUp',
      requestId: 'wake-eval-refresh:r11:1',
      text: 'unseen delta',
    });
  });

  it('discards silently when beforeAccept returns superseded', async () => {
    const fake = createFakeFork({
      steps: [{ assistantText: '{"shouldAct":true,"action":"Stale action"}', turnCount: 1 }],
    });
    const outcome = await evaluateWake({
      runId: 'r12',
      fork: fake.fork,
      prompt: basePrompt(),
      beforeAccept: async () => ({ kind: 'discard', reason: 'superseded' }),
    });
    expect(outcome).toEqual({
      status: 'discarded',
      reason: 'superseded',
      forkAt: DEFAULT_FORK_AT,
      turnsUsed: 1,
      schemaCorrections: 0,
      wrapUpSent: false,
    });
  });

  it('propagates final sanitized result.usage without double counting idle snapshots', async () => {
    const fork: EphemeralFork = {
      forkAt: DEFAULT_FORK_AT,
      async run(_prompt, onIdle) {
        const cont = await onIdle({
          assistantText: '{"shouldAct":true,"action":"Act with usage"}',
          turnCount: 2,
          remainingTurns: 4,
          idleCount: 1,
          latestEntryId: DEFAULT_FORK_AT,
          elapsedMs: 100,
          remainingMs: 5000,
          stopReason: 'stop',
          errorMessage: undefined,
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cost: 0.001 },
        });
        if (cont.kind !== 'complete') throw new Error('expected complete');
        return {
          status: 'completed',
          value: cont.value,
          forkAt: DEFAULT_FORK_AT,
          turnCount: 2,
          elapsedMs: 150,
          usage: {
            inputTokens: 250,
            outputTokens: 60,
            totalTokens: 310,
            cost: 0.0025,
            cacheReadTokens: Number.NaN,
            cacheWriteTokens: -3,
            secret: 'LEAK',
          } as unknown as NonNullable<ForkIdleState['usage']>,
        };
      },
      async steer() {},
      async followUp() {},
      async abort() {},
      async dispose() {},
    };
    const outcome = await evaluateWake({
      runId: 'usage-final',
      fork,
      prompt: basePrompt(),
    });
    expect(outcome.status).toBe('act');
    expect(outcome.usage).toEqual({
      inputTokens: 250,
      outputTokens: 60,
      totalTokens: 310,
      cost: 0.0025,
    });
  });

  it('falls back to latest sanitized idle usage on failure when final result.usage is absent', async () => {
    const fork: EphemeralFork = {
      forkAt: DEFAULT_FORK_AT,
      async run(_prompt, onIdle) {
        await onIdle({
          assistantText: undefined,
          turnCount: 1,
          remainingTurns: 3,
          idleCount: 1,
          latestEntryId: DEFAULT_FORK_AT,
          elapsedMs: 80,
          remainingMs: 1000,
          stopReason: 'toolUse',
          errorMessage: undefined,
          usage: { inputTokens: 80, outputTokens: 15, totalTokens: 95 },
        });
        return {
          status: 'timeout',
          reason: 'deadline exceeded',
          forkAt: DEFAULT_FORK_AT,
          turnCount: 1,
          elapsedMs: 1080,
        };
      },
      async steer() {},
      async followUp() {},
      async abort() {},
      async dispose() {},
    };
    const outcome = await evaluateWake({
      runId: 'usage-partial-timeout',
      fork,
      prompt: basePrompt(),
    });
    expect(outcome.status).toBe('discarded');
    if (outcome.status === 'discarded') expect(outcome.reason).toBe('timeout');
    expect(outcome.usage).toEqual({ inputTokens: 80, outputTokens: 15, totalTokens: 95 });
  });

  it('omits usage when neither final result nor idle state reports valid usage', async () => {
    const fork: EphemeralFork = {
      forkAt: DEFAULT_FORK_AT,
      async run() {
        return {
          status: 'error',
          reason: 'provider boom',
          forkAt: DEFAULT_FORK_AT,
          turnCount: 1,
          elapsedMs: 50,
        };
      },
      async steer() {},
      async followUp() {},
      async abort() {},
      async dispose() {},
    };
    const outcome = await evaluateWake({
      runId: 'usage-unavailable',
      fork,
      prompt: basePrompt(),
    });
    expect(outcome.status).toBe('discarded');
    expect(outcome).not.toHaveProperty('usage');
    expect(outcome).not.toHaveProperty('usage');
  });
});

describe('adaptive wake nextWakeMs bounds and normalization', () => {
  it('resolves default max from periodMs and default min from safety floor or quarter of max capped at max', () => {
    expect(resolveAdaptiveWakeBounds({ periodMs: 3_600_000 })).toEqual({
      minPeriodMs: 900_000,
      maxPeriodMs: 3_600_000,
    });
    expect(resolveAdaptiveWakeBounds({ periodMs: 600_000 })).toEqual({
      minPeriodMs: 300_000,
      maxPeriodMs: 600_000,
    });
    expect(resolveAdaptiveWakeBounds({ periodMs: 120_000 })).toEqual({
      minPeriodMs: 120_000,
      maxPeriodMs: 120_000,
    });
    expect(resolveAdaptiveWakeBounds({ periodMs: 1_800_000, minPeriodMs: 600_000, maxPeriodMs: 3_600_000 })).toEqual({
      minPeriodMs: 600_000,
      maxPeriodMs: 3_600_000,
    });
    expect(resolveAdaptiveWakeBounds({ periodMs: 1_800_000, minPeriodMs: 1_800_000, maxPeriodMs: 1_800_000 })).toEqual({
      minPeriodMs: 1_800_000,
      maxPeriodMs: 1_800_000,
    });
    expect(resolveAdaptiveWakeBounds({})).toBeUndefined();
  });

  it('falls back to max for missing or invalid nextWakeMs and clamps valid integers', () => {
    const bounds = { minPeriodMs: 300_000, maxPeriodMs: 1_200_000 };
    expect(normalizeNextWakeMs(undefined, bounds)).toBe(1_200_000);
    expect(normalizeNextWakeMs(null, bounds)).toBe(1_200_000);
    expect(normalizeNextWakeMs('600000', bounds)).toBe(1_200_000);
    expect(normalizeNextWakeMs(true, bounds)).toBe(1_200_000);
    expect(normalizeNextWakeMs(Number.NaN, bounds)).toBe(1_200_000);
    expect(normalizeNextWakeMs(Number.POSITIVE_INFINITY, bounds)).toBe(1_200_000);
    expect(normalizeNextWakeMs(600_000.5, bounds)).toBe(1_200_000);
    expect(normalizeNextWakeMs(0, bounds)).toBe(1_200_000);
    expect(normalizeNextWakeMs(-1_000, bounds)).toBe(1_200_000);
    expect(normalizeNextWakeMs(60_000, bounds)).toBe(300_000);
    expect(normalizeNextWakeMs(2_400_000, bounds)).toBe(1_200_000);
    expect(normalizeNextWakeMs(600_000, bounds)).toBe(600_000);
  });

  it('parses nextWakeMs on both quiet and act decisions with bounds', () => {
    const bounds = { minPeriodMs: 300_000, maxPeriodMs: 1_800_000 };
    expect(parseWakeDecision('{"shouldAct":false,"action":null,"nextWakeMs":600000}', bounds)).toEqual({
      ok: true,
      value: { shouldAct: false, action: null, nextWakeMs: 600_000 },
    });
    expect(parseWakeDecision('{"shouldAct":false,"action":null,"nextWakeMs":1000}', bounds)).toEqual({
      ok: true,
      value: { shouldAct: false, action: null, nextWakeMs: 300_000 },
    });
    expect(parseWakeDecision('{"shouldAct":false,"action":null,"nextWakeMs":9999999}', bounds)).toEqual({
      ok: true,
      value: { shouldAct: false, action: null, nextWakeMs: 1_800_000 },
    });
    expect(parseWakeDecision('{"shouldAct":false,"action":null,"nextWakeMs":"bad"}', bounds)).toEqual({
      ok: true,
      value: { shouldAct: false, action: null, nextWakeMs: 1_800_000 },
    });
    expect(parseWakeDecision('{"shouldAct":true,"action":"Check status","nextWakeMs":450000}', bounds)).toEqual({
      ok: true,
      value: { shouldAct: true, action: 'Check status', nextWakeMs: 450_000 },
    });
    expect(parseWakeDecision('{"shouldAct":true,"action":"Check status","nextWakeMs":null}', bounds)).toEqual({
      ok: true,
      value: { shouldAct: true, action: 'Check status', nextWakeMs: 1_800_000 },
    });
  });

  it('rejects invalid nextWakeMs when bounds are not supplied', () => {
    expect(parseWakeDecision('{"shouldAct":false,"action":null,"nextWakeMs":"bad"}').ok).toBe(false);
    expect(parseWakeDecision('{"shouldAct":true,"action":"ok","nextWakeMs":1.5}').ok).toBe(false);
    expect(parseWakeDecision('{"shouldAct":true,"action":"ok","nextWakeMs":0}').ok).toBe(false);
    expect(parseWakeDecision('{"shouldAct":false,"action":null,"nextWakeMs":600000}')).toEqual({
      ok: true,
      value: { shouldAct: false, action: null, nextWakeMs: 600_000 },
    });
  });

  it('includes adaptive bounds and nextWakeMs format in buildWakeEvaluationPrompt', () => {
    const prompt = buildWakeEvaluationPrompt(
      basePrompt({
        periodMs: 3_600_000,
        minPeriodMs: 600_000,
        maxPeriodMs: 7_200_000,
      }),
    );
    expect(prompt).toContain('minPeriodMs=600000, maxPeriodMs=7200000');
    expect(prompt).toContain('"nextWakeMs":<integer ms between 600000 and 7200000');
  });

  it('clamps and propagates nextWakeMs through evaluateWake including fixed legacy bounds', async () => {
    const clampedFake = createFakeFork({
      steps: [{ assistantText: '{"shouldAct":false,"action":null,"nextWakeMs":120000}', turnCount: 1 }],
    });
    const clamped = await evaluateWake({
      runId: 'adaptive-clamp',
      fork: clampedFake.fork,
      prompt: basePrompt({ periodMs: 3_600_000, minPeriodMs: 600_000, maxPeriodMs: 3_600_000 }),
    });
    expect(clamped.status).toBe('no-op');
    if (clamped.status === 'no-op') {
      expect(clamped.decision.nextWakeMs).toBe(600_000);
    }

    const fixedFake = createFakeFork({
      steps: [{ assistantText: '{"shouldAct":true,"action":"Check","nextWakeMs":600000}', turnCount: 1 }],
    });
    const fixed = await evaluateWake({
      runId: 'adaptive-fixed',
      fork: fixedFake.fork,
      prompt: basePrompt({ periodMs: 1_800_000, minPeriodMs: 1_800_000, maxPeriodMs: 1_800_000 }),
    });
    expect(fixed.status).toBe('act');
    if (fixed.status === 'act') {
      expect(fixed.decision.nextWakeMs).toBe(1_800_000);
    }
  });
});
