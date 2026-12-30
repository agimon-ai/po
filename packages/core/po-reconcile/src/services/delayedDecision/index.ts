import type { Reconciler } from '../reconciliation';
import type { DelayedDecisionInput, DelayedDecisionResult, EvidenceForecast } from './type';

interface Action {
  loss: bigint;
  weighted: bigint[];
}

function integer(value: number, minimum = 0): bigint {
  if (!Number.isSafeInteger(value) || value < minimum) throw new RangeError('Invalid scenario weight or utility.');
  return BigInt(value);
}

/** For a fixed loss cap choose once per observable signal, never once per hidden world. */
function probeValue(probe: EvidenceForecast, actions: Action[], unknown: bigint, total: bigint): bigint {
  const cost = integer(probe.cost);
  if (probe.unknownLoss === null) return 0n;
  const loss = integer(probe.unknownLoss);
  for (const signal of probe.signals) {
    if (typeof signal !== 'string') throw new TypeError('Expected a signal for every scenario.');
  }
  const best = new Map<string, bigint>();
  let sum = 0n;
  let optimum = 0n;
  // Increasing loss caps admit one more action at a time. The unknown world can mimic any signal.
  for (const action of actions) {
    const bySignal = new Map<string, bigint>();
    probe.signals.forEach((signal, i) => bySignal.set(signal, (bySignal.get(signal) ?? 0n) + action.weighted[i]!));
    for (const [signal, gain] of bySignal) {
      const previous = best.get(signal) ?? 0n;
      if (gain > previous) {
        best.set(signal, gain);
        sum += gain - previous;
      }
    }
    const score = sum - unknown * action.loss;
    if (score > optimum) optimum = score;
  }
  return optimum - total * cost - unknown * loss;
}

/**
 * One evidence step followed by an optional action. No reservations, I/O or inferred authority.
 * Rebuild after every relevant event. Check permission again and call begin before any dispatch.
 */
export function delayedDecision(engine: Reconciler, input: DelayedDecisionInput): DelayedDecisionResult {
  const weights = Array.from(input.weights, (w) => integer(w, 1));
  const unknown = integer(input.unknownWeight);
  const total = weights.reduce((sum, w) => sum + w, unknown);
  if (total === 0n) throw new RangeError('Expected positive total scenario weight.');

  const ids = new Set<string>();
  function register(id: string, count: number) {
    if (!id || ids.has(id)) throw new TypeError('Expected distinct nonempty option IDs.');
    if (count !== weights.length) throw new RangeError('Expected one entry per scenario.');
    ids.add(id);
  }

  // Compare exact numerators. Abstention is always available at zero.
  let maximum = 0n;
  const best: Array<DelayedDecisionResult['best'][number]> = [];
  function consider(kind: 'act' | EvidenceForecast['kind'], id: string, score: bigint) {
    if (score <= 0n || score < maximum) return;
    if (score > maximum) best.length = 0;
    maximum = score;
    best.push({ kind, id });
  }

  const actions: Action[] = [];
  for (const { proposal, gains, unknownLoss } of input.actions) {
    register(proposal.id, gains.length);
    if (unknownLoss === null || engine.check(proposal, input.intent) !== 'ready') continue;
    const loss = integer(unknownLoss);
    const weighted = weights.map((w, i) => w * integer(gains[i]!, Number.MIN_SAFE_INTEGER));
    const score = weighted.reduce((sum, gain) => sum + gain, -unknown * loss);
    consider('act', proposal.id, score);
    // A poor unconditional action can still be valuable after an informative observation.
    actions.push({ loss, weighted });
  }
  actions.sort((a, b) => Number(a.loss - b.loss));
  for (const probe of input.probes) {
    register(probe.id, probe.signals.length);
    if (probe.kind !== 'observe' && probe.kind !== 'wait' && probe.kind !== 'ask') {
      throw new TypeError('Expected an evidence option.');
    }
    consider(probe.kind, probe.id, probeValue(probe, actions, unknown, total));
  }
  return { best, value: Number(maximum) / Number(total) };
}
