import { PluginCycleError } from '../../dataTypes/effectErrors';
import type { PluginInstallCandidate, PluginInstallOrderResult } from './type';

const byName = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Orders one scope install so a package mounts after the packages that provide what it injects. Packages with
 * no dependency between them keep their arrival (preset) order, so contribution winners stay where they are. A
 * contract provided twice at the level is refused rather than won by whichever provider mounts first. Packages
 * in a cycle (and those that depend on one) still join the order at the end, where they wait as before, but each
 * cycle is reported with its path.
 */
export function pluginInstallOrder(candidates: readonly PluginInstallCandidate[]): PluginInstallOrderResult {
  const providers = new Map<string, string[]>();
  for (const candidate of candidates)
    for (const contract of new Set(candidate.provides)) {
      const list = providers.get(contract) ?? [];
      list.push(candidate.name);
      providers.set(contract, list);
    }
  const duplicates = [...providers]
    .filter(([, names]) => names.length > 1)
    .map(([contract, names]) => ({ contract, providers: [...names].sort(byName) }))
    .sort((left, right) => byName(left.contract, right.contract));
  const refused = new Map(
    duplicates.flatMap(({ contract, providers: names }) =>
      names.map((name) => [name, `contract '${contract}' is provided by ${names.join(' and ')}`] as const),
    ),
  );

  const names = candidates.map(({ name }) => name).filter((name) => !refused.has(name));
  const arrival = new Map(names.map((name, index) => [name, index]));
  const byArrival = (left: string, right: string): number => arrival.get(left)! - arrival.get(right)!;
  const needs = new Map<string, string[]>(names.map((name) => [name, []]));
  for (const candidate of candidates) {
    if (refused.has(candidate.name)) continue;
    const required = new Set<string>();
    for (const contract of candidate.injects) {
      const provider = providers.get(contract);
      if (provider?.length === 1 && provider[0] !== candidate.name && !refused.has(provider[0]!))
        required.add(provider[0]!);
    }
    needs.set(candidate.name, [...required].sort(byArrival));
  }

  // Kahn's algorithm; the ready set stays in arrival order, so only a dependency moves a package.
  const waiting = new Map(names.map((name) => [name, needs.get(name)!.length]));
  const dependents = new Map<string, string[]>(names.map((name) => [name, []]));
  for (const name of names) for (const need of needs.get(name)!) dependents.get(need)!.push(name);
  const ready = names.filter((name) => waiting.get(name) === 0);
  const order: string[] = [];
  while (ready.length > 0) {
    const next = ready.shift()!;
    order.push(next);
    for (const dependent of dependents.get(next)!) {
      const left = waiting.get(dependent)! - 1;
      waiting.set(dependent, left);
      if (left === 0) {
        ready.push(dependent);
        ready.sort(byArrival);
      }
    }
  }

  const stuck = names.filter((name) => !order.includes(name));
  const stuckSet = new Set(stuck);
  const cycles: string[][] = [];
  const inCycle = new Set<string>();
  for (const start of stuck) {
    if (inCycle.has(start)) continue;
    // Follow the first stuck dependency until a package repeats: every stuck package leads into a cycle.
    const path: string[] = [];
    const seen = new Map<string, number>();
    let at: string | undefined = start;
    while (at !== undefined && !seen.has(at)) {
      seen.set(at, path.length);
      path.push(at);
      at = needs.get(at)!.find((need) => stuckSet.has(need));
    }
    if (at === undefined || inCycle.has(at)) continue;
    const cycle = path.slice(seen.get(at));
    for (const member of cycle) inCycle.add(member);
    const first = cycle.indexOf([...cycle].sort(byName)[0]!);
    cycles.push([...cycle.slice(first), ...cycle.slice(0, first)]);
  }
  cycles.sort((left, right) => byName(left[0]!, right[0]!));

  return {
    order: [...order, ...stuck],
    cycles: cycles.map((path) => new PluginCycleError({ path })),
    duplicates,
    refused,
  };
}
