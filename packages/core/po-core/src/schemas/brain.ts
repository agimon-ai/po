import type { PoApiScope } from './packageApi';
import type { PoServerBundleEntry } from './serverBundle';

/** Detached descriptions only. No service values, fibers, paths or callbacks cross this boundary. */
export interface BrainScope {
  id: string;
  level: PoApiScope;
}

export interface BrainOwner {
  kind: 'host' | 'package' | 'unknown';
  packageName: string | null;
  origin: NonNullable<PoServerBundleEntry['origin']>;
}

export interface BrainService {
  /** Ownership relative to the scope requesting this snapshot. */
  provenance?: 'native' | 'inherited' | 'session-local-fallback' | 'session-projection';
  declaredScope?: PoApiScope;
  physicalScope?: PoApiScope;
  /** Workspace contract ID explicitly projected by this session service. */
  projectionOf?: string;
  id: string;
  name: string;
  scope: BrainScope;
  visibleFrom: BrainScope;
  owner: BrainOwner;
  public: boolean;
  description: string | null;
}

export interface BrainConsumer {
  id: string;
  name: string;
  scope: BrainScope;
  owner: BrainOwner;
}

/** Declared injections only, never inferred from ctx.get or requirePo helpers. */
export interface BrainEdge {
  consumer: string;
  service: string | null;
  name: string;
  status: 'resolved' | 'waiting';
  /** `inject` edges remount the consumer when the service changes; `follow` edges notify it in place. */
  kind?: 'inject' | 'follow';
}

export interface BrainPackage {
  scope: BrainScope;
  owner: BrainOwner;
  web: PoWebBrainMetadata | null;
  /** Installed native-half metadata; browser mount inventories omit it. */
  native?: PoWebBrainMetadata | null;
  /** Declared hook events on the serving generation, not a claim of active registration. */
  declaredHooks?: string[];
}

export interface BrainServicesSnapshot {
  scope: BrainScope;
  scopes: BrainScope[];
  packages: BrainPackage[];
  /** Exact published browser mounts, when the host supplied every scope's inventory. */
  clientPackages?: BrainPackage[];
  services: BrainService[];
  consumers: BrainConsumer[];
  edges: BrainEdge[];
  diagnostics: string[];
}

export interface BrainSlot {
  id: string;
  name: string;
  scope: BrainScope;
  owner: BrainOwner;
  description: string | null;
  parent: string | null;
  kind: 'data' | 'component';
}

export interface BrainFill {
  id: string;
  slot: string | null;
  scope: BrainScope;
  owner: BrainOwner;
  /** Unverified identities are not evidence of placement or of a currently rendered component. */
  placement: 'verified' | 'unverified';
}

export interface BrainSlotsSnapshot {
  scope: BrainScope;
  scopes: BrainScope[];
  slots: BrainSlot[];
  fills: BrainFill[];
  diagnostics: string[];
}

/** Additive manifest metadata. Older manifests omit this block rather than claiming no slots. */
export interface PoWebBrainMetadata {
  version: 1;
  slots: {
    name: string;
    scope: PoApiScope;
    description?: string;
    parent?: string;
    kind: 'data' | 'component';
  }[];
  fills: {
    id: string;
    slot: string | null;
    scope: PoApiScope;
    placement: 'verified' | 'unverified';
  }[];
  diagnostics: string[];
}

/** Host-owned data updated when a browser composition publishes, never by a remote request. */
export interface PoClientPluginInventory {
  available: boolean;
  packages: { owner: BrainOwner; web: PoWebBrainMetadata | null }[];
}

/** Bound and project untrusted descriptive manifests without carrying executable fields. */
export function parsePoWebBrainMetadata(value: unknown): PoWebBrainMetadata | undefined {
  const record = (input: unknown): input is Record<string, unknown> =>
    input !== null && typeof input === 'object' && !Array.isArray(input);
  const text = (input: unknown): input is string => typeof input === 'string' && input.length <= 16_384;
  const identity = (input: unknown): input is string => text(input) && input.trim().length > 0;
  const scope = (input: unknown): input is PoApiScope =>
    input === 'host' || input === 'workspace' || input === 'session';
  const list = (input: unknown): input is unknown[] => Array.isArray(input) && input.length <= 4096;
  if (!record(value) || value.version !== 1 || !list(value.slots) || !list(value.fills) || !list(value.diagnostics))
    return undefined;
  const slots: PoWebBrainMetadata['slots'] = [];
  const fills: PoWebBrainMetadata['fills'] = [];
  for (const slot of value.slots) {
    if (
      !record(slot) ||
      !identity(slot.name) ||
      !scope(slot.scope) ||
      (slot.kind !== 'data' && slot.kind !== 'component') ||
      (slot.description !== undefined && !text(slot.description)) ||
      (slot.parent !== undefined && !identity(slot.parent))
    )
      return undefined;
    slots.push({
      name: slot.name,
      scope: slot.scope,
      kind: slot.kind,
      ...(slot.description === undefined ? {} : { description: slot.description }),
      ...(slot.parent === undefined ? {} : { parent: slot.parent }),
    });
  }
  for (const fill of value.fills) {
    if (
      !record(fill) ||
      !identity(fill.id) ||
      !scope(fill.scope) ||
      (fill.slot !== null && !identity(fill.slot)) ||
      (fill.placement !== 'verified' && fill.placement !== 'unverified') ||
      (fill.placement === 'verified' && fill.slot === null)
    )
      return undefined;
    fills.push({ id: fill.id, scope: fill.scope, slot: fill.slot, placement: fill.placement });
  }
  if (!value.diagnostics.every(text)) return undefined;
  const metadata: PoWebBrainMetadata = { version: 1, slots, fills, diagnostics: [...value.diagnostics] };
  return new TextEncoder().encode(JSON.stringify(metadata)).byteLength <= 1024 * 1024 ? metadata : undefined;
}
