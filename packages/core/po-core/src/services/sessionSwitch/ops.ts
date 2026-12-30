/** Pure helpers for the session settings switch: identifier checks, declarative ops, folding and instructions. */
import { Context, Effect } from 'effect';

import { SwitchFailure } from '../../dataTypes/sessionSwitchErrors';
import type {
  ModeSwitchFacts,
  SessionSwitchAxis,
  SessionSwitchOp,
  SessionSwitchOps,
  SessionSwitchRequest,
  SessionSwitchStatus,
  SessionSwitchValues,
} from '../../schemas/sessionSwitch';
import type { Active, Member } from './type';

/** Quiet period reset by every coalesced request while waiting. */
export const SwitchQuietMs = Context.Reference<number>('po/SwitchQuietMs', { defaultValue: () => 150 });
/** Upper bound on collection after the first request, regardless of new requests. */
export const SwitchCollectCapMs = Context.Reference<number>('po/SwitchCollectCapMs', { defaultValue: () => 1500 });
export const attempt = <T>(run: () => Promise<T>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new SwitchFailure({ cause }) });

export const axes = ['mode', 'preset', 'profile', 'domains', 'model', 'thinking', 'fast'] as const;
export const multi = (axis: SessionSwitchAxis) => axis === 'mode' || axis === 'domains';
export const capability = (axis: SessionSwitchAxis) => axis !== 'model' && axis !== 'thinking' && axis !== 'fast';

export function check(values: readonly unknown[]) {
  if (
    values.length > 128 ||
    values.some((value) => typeof value !== 'string' || value.length > 512 || /[\r\n\0]/.test(value))
  )
    throw new Error('Invalid session setting identifier.');
  return [...new Set(values as string[])];
}
export function normalize(input: SessionSwitchValues): SessionSwitchValues {
  const result: SessionSwitchValues = {};
  for (const axis of axes) {
    const values = input[axis];
    if (values) result[axis] = check(values);
  }
  return result;
}
export function normalizeOps(input: SessionSwitchOps | undefined): SessionSwitchOps {
  const result: SessionSwitchOps = {};
  for (const axis of axes) {
    const op = input?.[axis];
    if (!op) continue;
    if (op.kind === 'set') result[axis] = { kind: 'set', values: check(op.values) };
    else if (op.kind === 'patch')
      result[axis] = {
        kind: 'patch',
        ...(op.add ? { add: check(op.add) } : {}),
        ...(op.remove ? { remove: check(op.remove) } : {}),
      };
    else throw new Error('Invalid session setting op.');
  }
  return result;
}
/** Multi-value axes are independent toggles against the request's own source; others are a single choice. */
export function deriveOps(
  from: SessionSwitchValues,
  to: SessionSwitchValues,
  explicit: SessionSwitchOps,
): SessionSwitchOps {
  const result: SessionSwitchOps = { ...explicit };
  for (const axis of axes) {
    const after = to[axis];
    if (result[axis] || !after) continue;
    const before = from[axis] ?? [];
    result[axis] = multi(axis)
      ? {
          kind: 'patch',
          add: after.filter((item) => !before.includes(item)),
          remove: before.filter((item) => !after.includes(item)),
        }
      : { kind: 'set', values: after };
  }
  return result;
}
export function applyOp(base: readonly string[], op: SessionSwitchOp): string[] {
  if (op.kind === 'set') return [...op.values];
  const remove = op.remove ?? [];
  return [...new Set([...base.filter((item) => !remove.includes(item)), ...(op.add ?? [])])];
}
export function same(axis: SessionSwitchAxis, left: readonly string[] = [], right: readonly string[] = []) {
  if (!multi(axis)) return JSON.stringify(left) === JSON.stringify(right);
  return left.length === right.length && left.every((item) => right.includes(item));
}
export const pick = (values: SessionSwitchValues, keys: readonly SessionSwitchAxis[]) =>
  Object.fromEntries(keys.flatMap((axis) => (values[axis] ? [[axis, values[axis]]] : []))) as SessionSwitchValues;
const contextAxes = axes.filter((axis) => capability(axis) || axis === 'model');
export function contextKey(values: SessionSwitchValues) {
  const context = pick(values, contextAxes);
  return Object.keys(context).length ? JSON.stringify(context) : undefined;
}

export function instructions({ from, to }: SessionSwitchStatus, approvedPlan: SessionSwitchRequest['approvedPlan']) {
  const capabilities = (['mode', 'domains'] as const).flatMap((axis) =>
    !to[axis]
      ? []
      : [
          {
            axis,
            added: to[axis].filter((item) => !from[axis]?.includes(item)),
            removed: from[axis]?.filter((item) => !to[axis]?.includes(item)) ?? [],
          },
        ],
  );
  const text =
    '[po-settings-switch]' +
    JSON.stringify({
      reason: 'session_settings_change',
      from,
      to,
      capabilities,
      ...(approvedPlan
        ? {
            approvedPlan: {
              path: approvedPlan.path,
              sha256: approvedPlan.sha256,
            },
          }
        : {}),
    });
  if (text.length > 32768) throw new Error('Switch description too large. Select fewer settings and retry.');
  return text;
}

const MAX_BATCH = 32;
export function member(change: SessionSwitchRequest): Member {
  if (change.runtimeIntent && !/^runtime:[a-zA-Z0-9_-]+$/.test(change.runtimeIntent.key))
    throw new Error('Invalid runtime intent.');
  const from = normalize(change.from),
    to = normalize(change.to);
  const ops = deriveOps(from, to, normalizeOps(change.ops));
  if (!Object.keys(ops).length || !change.authority) throw new Error('Missing switch target or authority.');
  return { ...change, from, to, ops, runtimeApplied: false };
}

export function admissionFacts(policy: SwitchRoutingPolicy, active: Active, item: Member) {
  const batch = active.queued ?? active.pending;
  const isolated = (entry: Member) => !!(entry.approvedPlan || entry.signal || policy.isolate(entry));
  return {
    type: 'admit' as const,
    queued: !!active.queued,
    sealed: !!active.sealed,
    collapsed: active.collapsed,
    isolated: !!active.withoutCompaction || isolated(item) || batch.members.some(isolated),
    full: batch.members.length >= MAX_BATCH || batch.members.length >= policy.batchLimit,
  };
}

/** Pure facts for XState guards. Resolve once for each session, never inside a guard. */
export interface SwitchRoutingPolicy {
  /** Additional session restrictions can narrow, never expand, a plugin's live availability. */
  allowMode: (facts: ModeSwitchFacts) => boolean;
  contextKey: typeof contextKey;
  isolate: (request: SessionSwitchRequest) => boolean;
  batchLimit: number;
}
export const SwitchRouting = Context.Reference<SwitchRoutingPolicy>('po/SessionSwitchRouting', {
  defaultValue: () => ({ allowMode: () => true, contextKey, isolate: () => false, batchLimit: MAX_BATCH }),
});
export const memberKey = (item: {
  from: SessionSwitchValues;
  ops: SessionSwitchOps;
  authority: string;
  runtimeIntent?: SessionSwitchRequest['runtimeIntent'];
  approvedPlan?: unknown;
}) => JSON.stringify([item.from, item.ops, item.authority, item.approvedPlan, item.runtimeIntent]);

// Compaction republishes host resources even when the applied settings stay identical.
// Keep the host revision on the receipt, but compare the actual selection and branch.
export function sourceKey(source: { branch: string; settings: string }): string {
  return JSON.stringify([source.branch, source.settings]);
}

/** The same keys identify winners, prompt revisions and unresolved failures. */
export function keys(item: Pick<Member, 'ops' | 'from' | 'runtimeIntent'>, base: SessionSwitchValues = {}) {
  const result = axes.flatMap((axis) => {
    const op = item.ops[axis];
    if (!op) return [];
    if (axis !== 'mode') return [axis];
    const ids =
      op.kind === 'set'
        ? [...(base.mode ?? item.from.mode ?? []), ...op.values]
        : [...(op.add ?? []), ...(op.remove ?? [])];
    return [...new Set(ids)].map((id) => 'mode:' + id);
  });
  if (item.runtimeIntent) result.push(item.runtimeIntent.key);
  return result;
}
