import { describe, expect, it } from 'vitest';

import type { PoHeadlessEventName, PoHeadlessHook } from '../../../../../src/exports/headless';
import { PO_HEADLESS_HOOK_STAGES, type PoHeadlessHookStage } from '../../../../../src/schemas/headlessCapabilities';
import { planHooks } from '../../../../../src/systems/main/adapters/headlessHookOrder';
import {
  isPoHeadlessHookStage,
  isValidHookName,
  normalizeHookStage,
  sanitizeHookNames,
} from '../../../../../src/systems/main/adapters/headlessHookPolicy';
import {
  ALWAYS_SERIAL_HOOK_EVENTS,
  INLINE_DECISION_HOOK_EVENTS,
  isBestEffortHookEligible,
  isBlockingPolicyHookEligible,
  isSerialHookEvent,
  type Owned,
} from '../../../../../src/systems/main/adapters/headlessHostSupport';

type HookEntry = Owned<PoHeadlessHook>;

function entry(
  name: string,
  opts: {
    event?: PoHeadlessEventName;
    source?: string;
    stage?: PoHeadlessHookStage;
    before?: readonly string[];
    after?: readonly string[];
    concurrent?: boolean;
    bestEffort?: boolean;
  } = {},
): HookEntry {
  const { event = 'agent_settled', source = `pkg-${name}`, ...rest } = opts;
  return {
    source,
    value: {
      event,
      name,
      ...rest,
      handle: () => {},
    } as PoHeadlessHook,
  };
}

function names(entries: readonly HookEntry[]): string[] {
  return entries.map((item) => item.value.name ?? item.source);
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const perm of permutations(rest)) out.push([items[i]!, ...perm]);
  }
  return out;
}

describe('headlessHookOrder stage planner', () => {
  it('returns empty plan for empty input', () => {
    const errors: Error[] = [];
    const plan = planHooks([], (error) => errors.push(error));
    expect(plan.ordered).toEqual([]);
    expect(plan.batches.size).toBe(0);
    expect(plan.ordering.size).toBe(0);
    expect(errors).toEqual([]);
  });

  it('orders hooks by fixed stage order and defaults omitted stage to normal', () => {
    const errors: Error[] = [];
    const finalize = entry('fin', { stage: 'finalize' });
    const normalDefault = entry('norm-default');
    const settle = entry('set', { stage: 'settle' });
    const prepare = entry('prep', { stage: 'prepare' });
    const guard = entry('grd', { stage: 'guard' });
    const normalExplicit = entry('norm-explicit', { stage: 'normal' });

    const plan = planHooks([finalize, normalDefault, settle, prepare, guard, normalExplicit], (error) =>
      errors.push(error),
    );

    expect(errors).toEqual([]);
    expect(names(plan.ordered)).toEqual(['grd', 'prep', 'norm-default', 'norm-explicit', 'set', 'fin']);
    // ordering map is keyed by Owned<PoHeadlessHook>, not raw hook value
    expect(plan.ordering.has(normalDefault)).toBe(true);
    expect(plan.ordering.get(normalDefault)?.stage).toBe('normal');
    expect(plan.ordering.get(normalDefault as unknown as HookEntry)?.batch).toBe(2);
    expect(plan.ordering.has(normalDefault.value as unknown as HookEntry)).toBe(false);
  });

  it('enforces same-stage before and after edges while keeping unrelated registration order', () => {
    const errors: Error[] = [];
    const c = entry('c', { after: ['b'] });
    const a = entry('a', { before: ['b'] });
    const unrelated = entry('unrelated');
    const b = entry('b');

    const plan = planHooks([c, a, unrelated, b], (error) => errors.push(error));
    expect(errors).toEqual([]);
    const result = names(plan.ordered);
    expect(result.indexOf('a')).toBeLessThan(result.indexOf('b'));
    expect(result.indexOf('b')).toBeLessThan(result.indexOf('c'));
    expect(result).toContain('unrelated');
  });

  it('accepts consistent cross-stage edges silently', () => {
    const errors: Error[] = [];
    const guard = entry('guard-hook', { stage: 'guard', before: ['finalize-hook'] });
    const finalize = entry('finalize-hook', { stage: 'finalize', after: ['guard-hook'] });

    const plan = planHooks([finalize, guard], (error) => errors.push(error));
    expect(errors).toEqual([]);
    expect(names(plan.ordered)).toEqual(['guard-hook', 'finalize-hook']);
    expect(plan.ordering.get(guard)?.crossStageConflicts).toBeUndefined();
    expect(plan.ordering.get(finalize)?.crossStageConflicts).toBeUndefined();
  });

  it('diagnoses and ignores contradictory cross-stage edges without breaking stage order', () => {
    const errors: Error[] = [];
    const guard = entry('guard-hook', { stage: 'guard' });
    const normal = entry('normal-hook', { stage: 'normal' });
    const prepare = entry('prepare-hook', { stage: 'prepare', after: ['normal-hook', 'normal-hook'] });
    const finalize = entry('finalize-hook', { stage: 'finalize', before: ['guard-hook', 'guard-hook'] });

    const plan = planHooks([finalize, prepare, normal, guard], (error) => errors.push(error));
    expect(names(plan.ordered)).toEqual(['guard-hook', 'prepare-hook', 'normal-hook', 'finalize-hook']);
    expect(errors).toHaveLength(2);
    expect(errors.map((e) => e.message).join('\n')).toContain('Contradictory cross-stage');
    expect(plan.ordering.get(prepare)?.crossStageConflicts).toEqual(['normal-hook']);
    expect(plan.ordering.get(finalize)?.crossStageConflicts).toEqual(['guard-hook']);
    expect(plan.ordering.get(guard)?.crossStageConflicts).toBeUndefined();
  });

  it('ignores missing optional targets and matches all active hooks sharing a name', () => {
    const errors: Error[] = [];
    const shared1 = entry('shared-target', { source: 'pkg-1' });
    const shared2 = entry('shared-target', { source: 'pkg-2' });
    const consumer = entry('consumer', { after: ['shared-target', 'missing-optional'] });

    const plan = planHooks([consumer, shared1, shared2], (error) => errors.push(error));
    expect(errors).toEqual([]);
    expect(plan.ordered.map((h) => h.source)).toEqual(['pkg-1', 'pkg-2', 'pkg-consumer']);
    expect(plan.ordering.get(consumer)?.after).toEqual(['shared-target', 'missing-optional']);
  });

  it('collapses same-stage cycles serially with resolved order indices without breaking dependents', () => {
    const errors: Error[] = [];
    const pre = entry('pre', { stage: 'prepare' });
    const a = entry('a', { after: ['b'], concurrent: true });
    const b = entry('b', { after: ['a'], concurrent: true });
    const post = entry('post', { after: ['a'] });

    const plan = planHooks([post, a, b, pre], (error) => errors.push(error));
    expect(names(plan.ordered)).toEqual(['pre', 'a', 'b', 'post']);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('Hook ordering cycle');
    expect(plan.ordering.get(a)?.cycle).toEqual([1, 2]);
    expect(plan.ordering.get(b)?.cycle).toEqual([1, 2]);
    expect(plan.ordering.get(a)?.concurrent).toBe(false);
    expect(plan.ordering.get(b)?.concurrent).toBe(false);
    expect(plan.ordering.get(a)?.batchSize).toBe(1);
    expect(plan.ordering.get(b)?.batchSize).toBe(1);
    expect(plan.ordering.get(post)?.cycle).toBeUndefined();
  });

  it('flushes concurrent batches at stage boundaries and keeps serial events strictly serial', () => {
    const errors: Error[] = [];
    const p1 = entry('p1', { stage: 'prepare', concurrent: true });
    const p2 = entry('p2', { stage: 'prepare', concurrent: true });
    const n1 = entry('n1', { stage: 'normal', concurrent: true });
    const n2 = entry('n2', { stage: 'normal', concurrent: true, after: ['n1'] });

    const plan = planHooks([p1, p2, n1, n2], (error) => errors.push(error));
    expect(errors).toEqual([]);
    const batches = plan.batches.get('agent_settled')!;
    expect(batches.map(names)).toEqual([['p1', 'p2'], ['n1'], ['n2']]);
    expect(plan.ordering.get(p1)).toMatchObject({ stage: 'prepare', batch: 0, batchSize: 2, concurrent: true });
    expect(plan.ordering.get(p2)).toMatchObject({ stage: 'prepare', batch: 0, batchSize: 2, concurrent: true });
    expect(plan.ordering.get(n1)).toMatchObject({ stage: 'normal', batch: 1, batchSize: 1, concurrent: true });
    expect(plan.ordering.get(n2)).toMatchObject({ stage: 'normal', batch: 2, batchSize: 1, concurrent: true });

    for (const serialEvent of ALWAYS_SERIAL_HOOK_EVENTS) {
      const s1 = entry('s1', { event: serialEvent as PoHeadlessEventName, concurrent: true });
      const s2 = entry('s2', { event: serialEvent as PoHeadlessEventName, concurrent: true });
      const serialPlan = planHooks([s1, s2], () => {});
      const serialBatches = serialPlan.batches.get(serialEvent as PoHeadlessEventName)!;
      expect(serialBatches).toHaveLength(2);
      expect(serialPlan.ordering.get(s1)?.concurrent).toBe(false);
      expect(serialPlan.ordering.get(s2)?.concurrent).toBe(false);
      expect(serialPlan.ordering.get(s1)?.batchSize).toBe(1);
    }
  });

  it('flags bestEffortPredecessor on explicit dependency against eligible best-effort hook', () => {
    const errors: Error[] = [];
    const producer = entry('best-effort-producer', { bestEffort: true });
    const consumer = entry('consumer', { after: ['best-effort-producer'] });

    const plan = planHooks([consumer, producer], (error) => errors.push(error));
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('best-effort');
    expect(plan.ordering.get(consumer)?.bestEffortPredecessor).toBe(true);
    expect(plan.ordering.get(producer)?.bestEffortPredecessor).toBeUndefined();

    // Inline decision events are not eligible for best-effort execution
    const inlineErrors: Error[] = [];
    const inlineProducer = entry('inline-producer', { event: 'context', bestEffort: true });
    const inlineConsumer = entry('inline-consumer', { event: 'context', after: ['inline-producer'] });
    const inlinePlan = planHooks([inlineConsumer, inlineProducer], (error) => inlineErrors.push(error));
    expect(inlineErrors).toEqual([]);
    expect(inlinePlan.ordering.get(inlineConsumer)?.bestEffortPredecessor).toBeUndefined();
  });

  it('sanitizes before, after, and crossStageConflicts metadata names', () => {
    const errors: Error[] = [];
    const guard = entry('guard-hook', { stage: 'guard' });
    const finalize = entry('finalize-hook', {
      stage: 'finalize',
      before: ['guard-hook', 'Bad Name', 'line\nbreak', 'valid-target', 'valid-target', 'a'.repeat(65)],
      after: ['UPPER', 'under_score', 'good-after'],
    });

    const plan = planHooks([finalize, guard], (error) => errors.push(error));
    expect(errors).toHaveLength(1);
    expect(plan.ordering.get(finalize)?.before).toEqual(['guard-hook', 'valid-target']);
    expect(plan.ordering.get(finalize)?.after).toEqual(['good-after']);
    expect(plan.ordering.get(finalize)?.crossStageConflicts).toEqual(['guard-hook']);
  });

  it('satisfies stage and named-edge invariants across all 120 permutations', () => {
    const items = [
      entry('g', { stage: 'guard' }),
      entry('p', { stage: 'prepare' }),
      entry('n1', { stage: 'normal' }),
      entry('n2', { stage: 'normal', after: ['n1'] }),
      entry('f', { stage: 'finalize' }),
    ];

    for (const perm of permutations(items)) {
      const errors: Error[] = [];
      const plan = planHooks(perm, (error) => errors.push(error));
      expect(errors).toEqual([]);
      expect(names(plan.ordered)).toEqual(['g', 'p', 'n1', 'n2', 'f']);
    }
  });
});

describe('headlessHostSupport hook helpers', () => {
  it('centralizes serial, best-effort, blocking-policy, stage, and name helpers', () => {
    expect(isSerialHookEvent('session_start')).toBe(true);
    expect(isSerialHookEvent('operation_after')).toBe(true);
    for (const event of INLINE_DECISION_HOOK_EVENTS) {
      expect(isSerialHookEvent(event)).toBe(true);
      expect(isBestEffortHookEligible(event)).toBe(false);
    }
    expect(isSerialHookEvent('agent_settled')).toBe(false);
    expect(isBestEffortHookEligible('agent_settled')).toBe(true);
    expect(isBlockingPolicyHookEligible('operation_before')).toBe(true);
    expect(isBlockingPolicyHookEligible('operation_after')).toBe(false);
    expect(isBlockingPolicyHookEligible('tool_call')).toBe(false);

    for (const stage of PO_HEADLESS_HOOK_STAGES) {
      expect(isPoHeadlessHookStage(stage)).toBe(true);
      expect(normalizeHookStage(stage)).toBe(stage);
    }
    expect(isPoHeadlessHookStage('invalid')).toBe(false);
    expect(normalizeHookStage(undefined)).toBe('normal');
    expect(normalizeHookStage('invalid')).toBe('normal');

    expect(isValidHookName('valid-hook-1')).toBe(true);
    expect(isValidHookName('Bad')).toBe(false);
    expect(isValidHookName('a'.repeat(65))).toBe(false);
    expect(sanitizeHookNames(['a', 'Bad', 'a', 'b-1', 'c_d'])).toEqual(['a', 'b-1']);
  });
});
