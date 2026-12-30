import type { SessionSwitchValues, SessionSwitchFence } from '../../schemas/sessionSwitch';
import { axes, applyOp, pick, same, memberKey } from './ops';
import { selectionOwner, type Member, type SwitchPorts } from './type';

export function append(list: Member[], item: Member) {
  // Mode-derived sampler values are defaults, never a replacement for an
  // explicit pick already admitted in this batch (including its receipt).
  if (item.requiresMode)
    for (const axis of ['model', 'thinking', 'fast'] as const)
      if (list.some((entry) => !entry.requiresMode && entry.ops[axis])) delete item.ops[axis];
  const key = memberKey(item);
  const previous = list.findIndex((entry) => memberKey(entry) === key);
  if (previous >= 0) list.splice(previous, 1);
  list.push(item);
}

function surviving(initial: SessionSwitchValues, list: Member[]) {
  if (!list.some((item) => item.requiresMode)) return list;
  let modes = initial.mode ?? list.find((item) => item.from.mode)?.from.mode ?? [];
  for (const { ops } of list) if (ops.mode) modes = applyOp(modes, ops.mode);
  return list.filter(({ requiresMode, ops, approvedPlan }) => {
    if (!requiresMode || approvedPlan) return true;
    const enabled =
      ops.mode?.kind === 'patch'
        ? !ops.mode.remove?.includes(requiresMode)
        : (ops.mode?.values.includes(requiresMode) ?? true);
    return modes.includes(requiresMode) === enabled;
  });
}
/** A repeated pick can need a runtime write with no settings delta. An inverse
 * that cancels a pending toggle must not acquire the device on collapse. */
function runtimeWrites(base: SessionSwitchValues, list: Member[]) {
  const winners = new Map<string, Member>();
  const toggled = new Set<string>();
  for (const item of list) {
    const intent = item.runtimeIntent;
    if (!intent) continue;
    const modes = base.mode ?? item.from.mode ?? [];
    const changed = item.ops.mode && !same('mode', modes, applyOp(modes, item.ops.mode));
    if (changed) toggled.add(intent.key);
    if (intent.alwaysApply && !toggled.has(intent.key)) winners.set(intent.key, item);
    else winners.delete(intent.key);
  }
  return winners;
}
export function fold(initial: SessionSwitchValues, requests: Member[]) {
  const list = surviving(initial, requests);
  const base = { ...initial };
  const target: SessionSwitchValues = {};
  for (const item of list)
    for (const axis of axes) {
      const op = item.ops[axis];
      if (!op) continue;
      base[axis] ??= item.from[axis] ?? [];
      target[axis] = applyOp(target[axis] ?? base[axis], op);
    }
  const changed = axes.filter((axis) => target[axis] && !same(axis, base[axis], target[axis]));
  return { base, target, runtime: runtimeWrites(base, requests), from: pick(base, changed), to: pick(target, changed) };
}

/** Drop overwritten sets and cancelled id patches before validation or side effects. */
export function execution(base: SessionSwitchValues, to: SessionSwitchValues, requests: Member[]) {
  const list = surviving(base, requests);
  const selected = new Map<Member, SessionSwitchValues>();
  for (const axis of axes) {
    const final = to[axis];
    if (!final) continue;
    const start = list.findLastIndex((item) => item.ops[axis]?.kind === 'set');
    const tail = list.slice(Math.max(start, 0));
    const last = new Map<string, Member>();
    for (const item of tail) {
      const op = item.ops[axis];
      if (op?.kind === 'patch') for (const id of [...(op.add ?? []), ...(op.remove ?? [])]) last.set(id, item);
    }
    // A multi-id owner patch needed for X may also change Y. Track the state
    // after surviving writes, so Y's final correction is not lost.
    let projected = base[axis] ?? [];
    for (const item of tail) {
      const op = item.ops[axis];
      if (!op) continue;
      if (
        op.kind === 'patch' &&
        ![...(op.add ?? []), ...(op.remove ?? [])].some(
          (id) => last.get(id) === item && projected.includes(id) !== final.includes(id),
        )
      )
        continue;
      projected = applyOp(projected, op);
      selected.set(item, { ...selected.get(item), [axis]: final });
    }
  }
  for (const item of runtimeWrites(base, requests).values()) if (!selected.has(item)) selected.set(item, {});
  const steps = list
    .filter((item) => selected.has(item) || item.approvedPlan)
    .map((item) => ({ item, target: selected.get(item) ?? {} }))
    .sort(
      (a, b) =>
        Number(!!b.item.requiresMode && !!b.target.mode) - Number(!!a.item.requiresMode && !!a.target.mode) ||
        Number(!a.target.model && !!(a.target.thinking || a.target.fast)) -
          Number(!b.target.model && !!(b.target.thinking || b.target.fast)),
    );
  // Publish direct host selections once. Profile owns the handoff when present.
  // The other members still validate and run their own after-apply callbacks.
  const owners = new Map<object, typeof steps>();
  for (const step of steps) {
    const owner = step.item[selectionOwner]?.host;
    if (!owner) continue;
    const group = owners.get(owner) ?? [];
    group.push(step);
    owners.set(owner, group);
  }
  for (const group of owners.values()) {
    if (group.length < 2) continue;
    const first = group[0]!;
    const lead = group.find((step) => step.target.profile) ?? first;
    const target: SessionSwitchValues = {};
    for (const step of group) {
      Object.assign(target, step.target);
      step.target = {};
    }
    lead.target = target;
    if (lead !== first) {
      steps.splice(steps.indexOf(lead), 1);
      steps.splice(steps.indexOf(first), 0, lead);
    }
  }
  return steps;
}

export async function commit(
  ports: SwitchPorts,
  signal: AbortSignal,
  from: SessionSwitchValues,
  to: SessionSwitchValues,
  steps: ReturnType<typeof execution>,
  fence: SessionSwitchFence,
) {
  if (!fence.current()) throw new Error('Expired settings mutation.');
  const undo: Array<() => Promise<void>> = [];
  try {
    if (ports.applyTarget && Object.keys(to).length) {
      const snapshot = await ports.snapshot?.(signal);
      signal.throwIfAborted();
      if (ports.rollback) undo.push(() => ports.rollback!(snapshot));
      await ports.applyTarget(from, to, fence);
    }
    for (const { item, target } of steps) {
      if (ports.applyTarget && !item.runtimeIntent) continue;
      signal.throwIfAborted();
      const snapshot = await item.snapshot?.(signal);
      signal.throwIfAborted();
      if (item.rollback && !item.irreversible) undo.push(() => item.rollback!(snapshot));
      await item.apply(signal, target, fence);
      if (item.runtimeIntent && item.irreversible) item.runtimeApplied = true;
    }
  } catch (error) {
    for (const rollback of undo.reverse())
      try {
        await rollback();
      } catch (fault) {
        ports.report(fault);
      }
    throw error;
  }
}
