import * as Graph from 'effect/Graph';

import type { PoHeadlessEventName, PoHeadlessHook, PoHeadlessLifecycleSnapshot } from '../../../exports/headless';
import { PO_HEADLESS_HOOK_STAGES, type PoHeadlessHookStage } from '../../../schemas/headlessCapabilities';
import { normalizeHookStage, sanitizeHookNames } from './headlessHookPolicy';
import { isBestEffortHookEligible, isSerialHookEvent, type Owned } from './headlessHostSupport';

type Hook = Owned<PoHeadlessHook>;

export type PoHeadlessHookOrdering = NonNullable<PoHeadlessLifecycleSnapshot['hooks'][number]['ordering']>;

export interface PoHeadlessHookPlan {
  ordered: Hook[];
  batches: Map<PoHeadlessEventName, Hook[][]>;
  ordering: ReadonlyMap<Hook, PoHeadlessHookOrdering>;
}

const STAGE_RANK = new Map<PoHeadlessHookStage, number>(PO_HEADLESS_HOOK_STAGES.map((stage, index) => [stage, index]));

const labelOf = (hook: Hook): string => hook.value.name ?? hook.source;

/** Compile only active hooks. A name refers to all matches in this event, never a required package. */
export function planHooks(entries: readonly Hook[], report: (error: Error) => void): PoHeadlessHookPlan {
  const batches = new Map<PoHeadlessEventName, Hook[][]>();
  const ordering = new Map<Hook, PoHeadlessHookOrdering>();
  const ordered = [...entries];
  const positions = new Map<PoHeadlessEventName, number[]>();
  entries.forEach(({ value: { event } }, index) => {
    const indices = positions.get(event) ?? [];
    indices.push(index);
    positions.set(event, indices);
  });
  for (const [event, indices] of positions) {
    const hooks = indices.map((index) => entries[index]!);
    const stages = hooks.map((hook) => normalizeHookStage(hook.value.stage));
    const ranks = stages.map((stage) => STAGE_RANK.get(stage)!);
    const sameStageNeeds = hooks.map(() => new Set<number>());
    const crossStageConflicts = hooks.map(() => [] as string[]);
    const reportedConflicts = new Set<string>();
    const bestEffortPredecessor = hooks.map(() => false);
    const reportedBestEffort = new Set<string>();
    const bestEffortEligible = isBestEffortHookEligible(event);

    const recordConflict = (
      i: number,
      direction: 'before' | 'after',
      targetName: string,
      targetStage: PoHeadlessHookStage,
    ) => {
      crossStageConflicts[i]!.push(targetName);
      const key = `${i}:${direction}:${targetName}`;
      if (reportedConflicts.has(key)) return;
      reportedConflicts.add(key);
      report(
        new Error(
          `Contradictory cross-stage hook edge on ${event}: ${labelOf(hooks[i]!)} (${stages[i]}) ${direction} ${targetName} (${targetStage}). Ignoring edge to preserve stage order.`,
        ),
      );
    };

    const recordBestEffortDependency = (dependent: number, predecessor: number) => {
      if (!bestEffortEligible || hooks[predecessor]!.value.bestEffort !== true) return;
      bestEffortPredecessor[dependent] = true;
      const key = `${dependent}:${predecessor}`;
      if (reportedBestEffort.has(key)) return;
      reportedBestEffort.add(key);
      report(
        new Error(
          `Hook ${labelOf(hooks[dependent]!)} on ${event} depends on best-effort hook ${labelOf(hooks[predecessor]!)}. A timed-out best-effort hook settles logically before external work may finish.`,
        ),
      );
    };

    hooks.forEach(({ value }, i) => {
      if (!value.after?.length && !value.before?.length) return;
      hooks.forEach(({ value: { name } }, j) => {
        if (!name || i === j) return;
        if (value.after?.includes(name)) {
          if (ranks[i]! === ranks[j]!) {
            sameStageNeeds[i]!.add(j);
            recordBestEffortDependency(i, j);
          } else if (ranks[i]! < ranks[j]!) {
            recordConflict(i, 'after', name, stages[j]!);
          } else {
            recordBestEffortDependency(i, j);
          }
        }
        if (value.before?.includes(name)) {
          if (ranks[i]! === ranks[j]!) {
            sameStageNeeds[j]!.add(i);
            recordBestEffortDependency(j, i);
          } else if (ranks[i]! > ranks[j]!) {
            recordConflict(i, 'before', name, stages[j]!);
          } else {
            recordBestEffortDependency(j, i);
          }
        }
      });
    });

    const serialEvent = isSerialHookEvent(event);
    const done = new Set<number>();
    const runs: Hook[][] = [];
    batches.set(event, runs);
    const batchIndexOf: number[] = [];
    const appliedConcurrent: boolean[] = [];
    const cycleOf: (readonly number[] | undefined)[] = [];
    let resolvedIndex = 0;

    for (const stage of PO_HEADLESS_HOOK_STAGES) {
      const stageMembers: number[] = [];
      for (let i = 0; i < hooks.length; i++) {
        if (stages[i] === stage) stageMembers.push(i);
      }
      if (!stageMembers.length) continue;

      const localOf = new Map<number, number>();
      stageMembers.forEach((member, local) => localOf.set(member, local));

      // Collapse cycles within the stage, not their dependents. Keep incoming and outgoing constraints intact.
      const graph = Graph.directed<number, void>((g) => {
        stageMembers.forEach((member) => Graph.addNode(g, member));
        stageMembers.forEach((member, local) => {
          sameStageNeeds[member]!.forEach((dep) => {
            const depLocal = localOf.get(dep);
            if (depLocal !== undefined) Graph.addEdge(g, local, depLocal, undefined);
          });
        });
      });

      const groups = Graph.stronglyConnectedComponents(graph)
        .map((group) => group.map((local) => stageMembers[local]!).sort((a, b) => a - b))
        .sort((a, b) => a[0]! - b[0]!);

      // Flush the concurrent batch accumulator at every stage boundary.
      let parallel = new Set<number>();
      while (groups.length) {
        const ready = groups.findIndex((group) =>
          group.every((i) => [...sameStageNeeds[i]!].every((j) => done.has(j) || group.includes(j))),
        );
        const group = groups.splice(ready, 1)[0]!;
        let cycleIndices: readonly number[] | undefined;
        if (group.length > 1) {
          cycleIndices = group.map((_, offset) => resolvedIndex + offset);
          const names = group.map((i) => labelOf(hooks[i]!));
          report(
            new Error(
              `Hook ordering cycle on ${event}: ${names.join(', ')}. Using serial registration order within cycle.`,
            ),
          );
        }
        for (const i of group) {
          const hook = hooks[i]!;
          const concurrent = group.length === 1 && hook.value.concurrent === true && !serialEvent;
          if (!concurrent || !parallel.size || [...sameStageNeeds[i]!].some((j) => parallel.has(j))) {
            runs.push([]);
            parallel = new Set();
          }
          const batchIndex = runs.length - 1;
          runs[batchIndex]!.push(hook);
          if (concurrent) parallel.add(i);
          batchIndexOf[i] = batchIndex;
          appliedConcurrent[i] = concurrent;
          cycleOf[i] = cycleIndices;
          ordered[indices[resolvedIndex]!] = hook;
          resolvedIndex += 1;
          done.add(i);
        }
      }
    }

    for (let i = 0; i < hooks.length; i++) {
      const hook = hooks[i]!;
      const conflictList = sanitizeHookNames(crossStageConflicts[i]);
      const batchIndex = batchIndexOf[i]!;
      ordering.set(hook, {
        stage: stages[i]!,
        before: sanitizeHookNames(hook.value.before),
        after: sanitizeHookNames(hook.value.after),
        concurrent: appliedConcurrent[i]!,
        batch: batchIndex,
        batchSize: runs[batchIndex]!.length,
        ...(cycleOf[i] ? { cycle: cycleOf[i] } : {}),
        ...(conflictList.length ? { crossStageConflicts: conflictList } : {}),
        ...(bestEffortPredecessor[i] ? { bestEffortPredecessor: true } : {}),
      });
    }
  }
  return { ordered, batches, ordering };
}
