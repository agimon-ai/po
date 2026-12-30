import type { MachineReadiness } from '@agimon-ai/po-core/sharedModels';
import type { PoWorkflowDefinitionRef } from '@agimon-ai/po-core/workflow';

type Definition = PoWorkflowDefinitionRef & { revision: string };
type Binding = 'shell' | 'attached-computer';

/** Derived by the destination from the requested action, never a caller assertion of eligibility. */
export type MachineRequirements = {
  workspaceId: string;
  packageName: string;
  capabilities: readonly string[];
  bindings: readonly Binding[];
} & ({ kind: 'session' | 'child' } | { kind: 'workflow'; definition: Definition });

export type { MachineReadiness };

/** Only call after a live, fully delegated execution.probe and a final grant check. */
export function projectMachineReadiness(options: {
  target: MachineReadiness['target'];
  generation: number | undefined;
  compatible: boolean;
  capacity: boolean;
  expiresAt?: number;
}): MachineReadiness[] {
  const { target, generation, compatible, capacity } = options;
  const observedAt = Date.now();
  const expiresAt = Math.min(observedAt + 15_000, options.expiresAt ?? Infinity);
  if (
    !generation ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= observedAt
  )
    return [];
  return [
    {
      target,
      generation,
      observedAt,
      expiresAt,
      state: !compatible ? 'incompatible' : capacity ? 'ready' : 'busy',
      capabilities: [],
    },
  ];
}

/** Trusted destination snapshot for this request, not a package advertisement. */
export interface MachineRuntime {
  generation: number;
  workspaceId: string;
  workspaceEligible: boolean;
  providerConsentSatisfied: boolean;
  policyAllows: boolean;
  mounted: readonly MachineRequirements['kind'][];
  definition?: Definition;
  packages: ReadonlyMap<string, ReadonlySet<string>>;
  bindings: readonly Binding[];
  capacity: boolean;
}

export interface MachineCandidate {
  target: MachineReadiness['target'];
  generation: number;
  /** Caller-bound membership, ownership/host_visibility and workspace discovery grant, fenced by generation. */
  visibleUntil(): number | undefined;
  /** Side-effect-free, deadline-bounded execution.probe. Undefined when unreachable. */
  probe(request: MachineRequirements): Promise<MachineRuntime | undefined>;
}

function visibilityDeadline(candidate: MachineCandidate): number {
  try {
    const expiry = candidate.visibleUntil();
    return expiry !== undefined && Number.isSafeInteger(expiry) ? expiry : 0;
  } catch {
    // A failed grant lookup must not reveal the host or suppress local results.
    return 0;
  }
}

function incompatible(request: MachineRequirements, runtime: MachineRuntime): MachineReadiness['reasons'] {
  if (!runtime.mounted.includes(request.kind)) return ['runtime'];
  if (request.kind === 'workflow') {
    const { source, key, revision } = request.definition;
    if (
      !source ||
      !key ||
      !revision ||
      runtime.definition?.source !== source ||
      runtime.definition.key !== key ||
      runtime.definition.revision !== revision
    )
      return ['definition'];
  }
  const mounted = runtime.packages.get(request.packageName);
  if (!mounted || !request.capabilities.every((name) => mounted.has(name))) return ['package'];
  if (!request.bindings.every((binding) => runtime.bindings.includes(binding))) return ['binding'];
  return undefined;
}

/** Advisory only. Do not reuse as admission authority. No provider shadowing or shared caller cache. */
export async function discoverMachineReadiness(
  candidates: readonly MachineCandidate[],
  request: MachineRequirements,
  now: () => number,
): Promise<MachineReadiness[]> {
  const observedAt = now();
  if (!Number.isSafeInteger(observedAt) || observedAt < 0) return [];
  const selected: {
    candidate: MachineCandidate;
    base: Pick<MachineReadiness, 'target' | 'generation' | 'observedAt' | 'expiresAt'>;
  }[] = [];
  for (const candidate of candidates) {
    const {
      target: { networkId, hostId, workspaceId },
      generation,
    } = candidate;
    if (
      workspaceId !== request.workspaceId ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      ![networkId, hostId, workspaceId].every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256)
    )
      continue;
    const expiresAt = Math.min(observedAt + 15_000, visibilityDeadline(candidate));
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= observedAt) continue;
    const base = { target: { networkId, hostId, workspaceId }, generation, observedAt, expiresAt };
    selected.push({ candidate, base });
    if (selected.length === 32) break;
  }
  const results = await Promise.all(
    selected.map(async ({ candidate, base }): Promise<MachineReadiness> => {
      const {
        generation,
        target: { workspaceId },
      } = base;
      try {
        const live = await candidate.probe(request);
        if (
          live?.generation === generation &&
          live.workspaceId === workspaceId &&
          live.workspaceEligible === true &&
          live.providerConsentSatisfied === true &&
          live.policyAllows === true
        ) {
          const reasons = incompatible(request, live);
          if (reasons) return { ...base, state: 'incompatible', reasons, capabilities: [] };
          const capabilities = (['shell', 'attached-computer'] as const).filter((binding) =>
            request.bindings.includes(binding),
          );
          return { ...base, state: live.capacity === true ? 'ready' : 'busy', capabilities };
        }
      } catch {
        // Never expose transport errors, manifests or denial details.
      }
      return { ...base, state: 'unavailable', capabilities: [] };
    }),
  );
  const completed = now();
  if (!Number.isSafeInteger(completed) || completed < observedAt) return [];
  return results.filter((result, index) => {
    const { candidate } = selected[index];
    result.expiresAt = Math.min(result.expiresAt, visibilityDeadline(candidate));
    return (
      candidate.generation === result.generation &&
      candidate.target.hostId === result.target.hostId &&
      candidate.target.networkId === result.target.networkId &&
      candidate.target.workspaceId === result.target.workspaceId &&
      Number.isSafeInteger(result.expiresAt) &&
      result.expiresAt > completed
    );
  });
}
