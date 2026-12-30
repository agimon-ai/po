import { describe, expect, it } from 'vitest';

import {
  delayedDecision,
  Reconciler,
  type ActionForecast,
  type DelayedDecisionInput,
  type EvidenceForecast,
} from '../../../src/exports';

function fixture() {
  const engine = new Reconciler();
  const base = engine.observe(new Map([['screen', 'original']]));
  const action = (id: string, gains: number[], unknownLoss: number | null): ActionForecast => ({
    proposal: { id, actor: 'planner', intent: 1, base, reads: [], writes: ['screen'] },
    gains,
    unknownLoss,
  });
  const select = (input: Partial<DelayedDecisionInput>) =>
    delayedDecision(engine, { intent: 1, weights: [6, 3], unknownWeight: 1, actions: [], probes: [], ...input });
  const probe: EvidenceForecast = {
    id: 'read',
    kind: 'observe',
    signals: ['present', 'absent'],
    cost: 1,
    unknownLoss: 0,
  };
  return { engine, action, select, probe };
}

describe('delayedDecision', () => {
  it('values a fresh read, not another interpretation of the same evidence', () => {
    const { action, probe, select } = fixture();
    const actions = [action('open', [-4, 10], 8)];
    expect(select({ actions })).toEqual({ best: [], value: 0 });
    expect(select({ actions, probes: [probe] })).toEqual({ best: [{ kind: 'observe', id: 'read' }], value: 1.2 });
    expect(select({ actions, probes: [{ ...probe, signals: ['same', 'same'] }] }).best).toEqual([]);
    expect(select({ actions, probes: [{ ...probe, cost: 3 }] }).best).toEqual([]);
    expect(select({ actions, probes: [{ ...probe, unknownLoss: 12 }] }).best).toEqual([]);
    expect(select({ actions, probes: [probe], unknownWeight: 4 }).best).toEqual([]);
  });

  it('can act on new evidence without an implicit commit or an automatic follow-up', () => {
    const { select, action, engine } = fixture();
    const a = action('open', [10], 8);
    const input = { actions: [a], weights: [9] };
    expect(select(input)).toEqual({ best: [{ kind: 'act', id: 'open' }], value: 8.2 });
    expect(engine.receipt('open')).toBeUndefined();
    expect(select({ ...input, intent: 2 }).best).toEqual([]);
    engine.observe(new Map([['screen', 'changed']]));
    expect(engine.begin(a.proposal, 1)).toBe('conflict');
    expect(select(input).best).toEqual([]);
  });

  it('excludes satisfied actions, duplicates and conflicting writes with unknown outcomes', () => {
    const { select, action, engine, probe } = fixture();
    const a = action('a', [20, 40], 1);
    const b = action('b', [40, 20], 1);
    const satisfied = { ...a, proposal: { ...a.proposal, expected: new Map([['screen', 'original']]) } };
    expect(select({ actions: [satisfied], probes: [probe] }).best).toEqual([]);
    expect(engine.begin(a.proposal, 1)).toBe('ready');
    engine.settle('a', 'unknown');
    expect(select({ actions: [a, b], probes: [probe] }).best).toEqual([]);
    engine.settle('a', 'rejected');
    expect(select({ actions: [a, b] }).best).toEqual([{ kind: 'act', id: 'b' }]);
  });

  it('charges the largest reachable unknown loss once and can omit a tempting high-loss branch', () => {
    const { select, action, probe } = fixture();
    const actions = [action('a', [4, -30], 2), action('b', [-30, 10], 7), action('c', [-30, 11], 70)];
    const probes = [{ ...probe, kind: 'wait' as const }];
    // (24 + 30 - 7 - 10) / 10, not (24 + 33 - 70 - 10) / 10.
    expect(select({ actions, probes })).toEqual({ best: [{ kind: 'wait', id: 'read' }], value: 3.7 });
    expect(select({ actions: actions.reverse(), probes }).value).toBe(3.7);
  });

  it('exposes ties instead of preferring arrival order or a write', () => {
    const { select, action, probe } = fixture();
    const actions = [action('b', [2, 2], 0), action('a', [2, 2], 0)];
    const result = select({ actions, probes: [{ ...probe, cost: 0, kind: 'ask' }] });
    expect(result.best.map((v) => v.id).sort()).toEqual(['a', 'b', 'read']);
    expect(result.value).toBe(1.8);
  });

  it('abstains without a loss bound or any modelled support', () => {
    const { select, action, probe } = fixture();
    expect(select({ actions: [action('a', [500, 100], null)], probes: [probe] }).best).toEqual([]);
    expect(select({ weights: [], actions: [action('b', [], 3)] }).best).toEqual([]);
    expect(select({ actions: [action('a', [-4, 10], 8)], probes: [{ ...probe, unknownLoss: null }] }).best).toEqual([]);
  });

  it('rejects malformed scenario data and ambiguous identifiers', () => {
    const { select, action, probe } = fixture();
    expect(() => select({ weights: [], unknownWeight: 0 })).toThrow(RangeError);
    expect(() => select({ weights: [1, -1] })).toThrow(RangeError);
    expect(() => select({ actions: [action('a', [1], 1)] })).toThrow(RangeError);
    expect(() => select({ actions: [action('a', [1, NaN], 1)] })).toThrow(RangeError);
    expect(() => select({ probes: [{ ...probe, signals: ['only'] }] })).toThrow(RangeError);
    expect(() => select({ probes: [{ ...probe, cost: -1 }] })).toThrow(RangeError);
    expect(() => select({ probes: [probe, probe] })).toThrow(TypeError);
  });

  it('preserves a one-unit margin after large cancelling products', () => {
    const { select, action } = fixture();
    const n = Number.MAX_SAFE_INTEGER;
    // n squared minus (n - 1) times (n + 1) would require an unsafe input. Shift both by one.
    const result = select({ weights: [n - 1, n - 2], unknownWeight: 0, actions: [action('a', [n - 1, -n], 0)] });
    expect(result.best).toEqual([{ kind: 'act', id: 'a' }]);
  });

  it('matches exhaustive deterministic policies over two possible signals', () => {
    const { select, action, probe } = fixture();
    for (const x of [-3, 0, 4])
      for (const y of [-2, 1, 5])
        for (const loss of [0, 3, 12]) {
          const actions = [action('a', [x, y], loss), action('b', [y, x], 2)];
          const choices = [...actions, action('abstain', [0, 0], 0)];
          for (const unknownWeight of [0, 1, 4])
            for (const cost of [0, 1, 3]) {
              const total = 9 + unknownWeight;
              let maximum = 0;
              for (const left of choices)
                for (const right of choices) {
                  const fee = left === right ? 0 : cost * total;
                  const score =
                    6 * left.gains[0]! +
                    3 * right.gains[1]! -
                    fee -
                    unknownWeight * Math.max(left.unknownLoss!, right.unknownLoss!);
                  maximum = Math.max(maximum, score);
                }
              const result = select({ actions, probes: [{ ...probe, cost }], unknownWeight });
              expect(result.value).toBe(maximum / total);
            }
        }
  });
});
