import type { BrainOwner, BrainScope, BrainServicesSnapshot } from '../schemas/brain';
import { PO_HOST_SERVICE_CONTRACTS } from '../schemas/hostServiceContracts';
import type { PoApiScope } from '../schemas/packageApi';
import { PO_SERVER_HOST_SERVICE } from '../schemas/serverPlugin';
import { PO_SERVER_SCOPE_SERVICE } from '../schemas/serverScope';
import type { Binding } from './serverScopeSupport';

interface DescribedScope {
  readonly label: string;
  readonly level: PoApiScope;
}

const describeScope = (scope: DescribedScope): BrainScope => ({ id: scope.label, level: scope.level });

/** Describes one bound contract at the scope that bound it, and records what a session contract projects. */
export function describeBinding(
  scope: DescribedScope,
  tagId: string,
  binding: Binding,
  native: boolean,
  projections: Map<string, string>,
): BrainServicesSnapshot['services'][number] {
  const hostOwned = binding.metadata.owner.kind === 'host';
  const host = hostOwned && PO_HOST_SERVICE_CONTRACTS.find((contract) => contract.name === tagId);
  const contract = binding.metadata.contracts.find(
    (candidate) => candidate.name === tagId && candidate.scope === (binding.declaredScope ?? scope.level),
  );
  const id = `${scope.label}:service:${tagId}`;
  if (scope.level === 'session' && !binding.fallback && typeof contract?.projectionOf === 'string')
    projections.set(id, contract.projectionOf);
  return {
    id,
    declaredScope: binding.declaredScope ?? scope.level,
    physicalScope: binding.physicalScope ?? scope.level,
    provenance: binding.fallback ? 'session-local-fallback' : native ? 'native' : 'inherited',
    name: tagId,
    scope: describeScope(scope),
    visibleFrom: describeScope(scope),
    owner: binding.metadata.owner,
    public: !!contract || !!host,
    description: contract?.description ?? binding.contract.description ?? null,
  };
}

/** Adds the contracts the runtime hands every package: the scope at every level, the host at host. */
export function describeRuntimeServices(scope: DescribedScope, native: boolean, result: BrainServicesSnapshot): void {
  const runtimeProvided = [PO_SERVER_SCOPE_SERVICE, ...(scope.level === 'host' ? [PO_SERVER_HOST_SERVICE] : [])];
  for (const name of runtimeProvided) {
    const id = `${scope.label}:service:${name}`;
    if (result.services.some((service) => service.id === id)) continue;
    const at = describeScope(scope);
    const owner: BrainOwner = { kind: 'host', packageName: null, origin: 'unknown' };
    result.services.push({
      id,
      name,
      declaredScope: scope.level,
      physicalScope: scope.level,
      provenance: native ? 'native' : 'inherited',
      scope: at,
      visibleFrom: at,
      owner,
      public: true,
      description: null,
    });
  }
}

/** Services are nearest first. Scope access itself is intentionally local at every level. */
export function describeOwnership(
  snapshot: BrainServicesSnapshot,
  projections: ReadonlyMap<string, string>,
): BrainServicesSnapshot {
  const nearest = new Map<string, string>();
  const byId = new Map(snapshot.services.map((service) => [service.id, service]));
  for (const service of snapshot.services) {
    if (service.name === PO_SERVER_SCOPE_SERVICE) continue;
    const shadow = nearest.get(service.name);
    if (shadow) snapshot.diagnostics.push(`${shadow} shadows ${service.id}`);
    nearest.set(service.name, service.id);

    const target = projections.get(service.id);
    if (!target || target === service.name || service.owner.kind !== 'package') continue;
    const consumer = `${service.scope.id}:consumer:${service.owner.packageName}`;
    const edge = snapshot.edges.find(
      (item) => item.consumer === consumer && item.name === target && item.kind === 'inject',
    );
    if (edge?.service && byId.get(edge.service)?.declaredScope === 'workspace') {
      service.provenance = 'session-projection';
      service.projectionOf = target;
    }
  }
  return snapshot;
}
