import type { PoServerMigrationsManifest } from '@agimon-ai/po-contract/db';

import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { PoApiContract } from './apiContracts';
import type { PoWebBrainMetadata } from './brain';
import type { PoApiScope } from './packageApi';

/** Every occurrence that can activate a package in this repository. */
export interface PoServerBundleOwner {
  readonly preset: string;
  readonly layer: string;
}

/** The selection fields that decide which package owners are active. */
export interface PoOwnerSelection {
  readonly preset: string;
  readonly activeLayers: readonly string[];
  /** Layers approved for this session on top of its preset; see `PoHeadlessSelection.extraLayers`. */
  readonly extraLayers?: readonly string[];
}

/**
 * Whether `owner` is active: the preset's default or one of its layers, or a layer approved for this
 * session. An approved layer may be owned through another preset, but never admits a `default` owner.
 */
export function isOwnerSelected(owner: PoServerBundleOwner, selection: PoOwnerSelection): boolean {
  if (owner.preset === selection.preset && (owner.layer === 'default' || selection.activeLayers.includes(owner.layer)))
    return true;
  return owner.layer !== 'default' && (selection.extraLayers?.includes(owner.layer) ?? false);
}

export interface PoServerGraphScopeDeclaration {
  readonly provides: readonly string[];
  readonly injects: readonly string[];
  readonly follows: readonly string[];
  readonly hooks: readonly string[];
}

/** Build evidence, not authority to provide or consume a service. */
export interface PoServerGraph {
  readonly version: 1;
  readonly packageName: string;
  readonly entry: string;
  readonly modules: Readonly<Record<string, { readonly sha256: string; readonly imports: readonly string[] }>>;
  readonly scopes: Readonly<Partial<Record<PoApiScope, PoServerGraphScopeDeclaration>>>;
}

export interface PoServerBundleEntry {
  readonly serverGraph?: PoServerGraph;
  /** A failed preflight retains the candidate for diagnostics but must never enter the importer. */
  readonly graphError?: string;
  readonly packageName: string;
  /** Host-measured runtime graph: Po implementation bytes, resolved dependency metadata
   * including shared Po core/config/profile implementations, not platform binaries.
   * Null or absent means incomplete and MUST NOT authorize
   * compatibility. Published non-Po dependencies carry name/version, not byte integrity.
   */
  readonly contentRevision?: string | null;
  /** Host-admitted distribution catalog origin, never inferred from a local path. */
  readonly origin?: 'po' | 'personal' | 'unknown';
  /** Validated additive client metadata, retained without importing browser code. */
  readonly webMetadata?: PoWebBrainMetadata;
  /** The same descriptive metadata for the package's native half. */
  readonly nativeMetadata?: PoWebBrainMetadata;
  /** Parsed at package load. Missing or malformed contracts cannot authorize federation. */
  readonly apiContract?: PoApiContract;
  /** The declared package-relative source entry, retained for attribution. */
  readonly entry: string;
  /** Absolute path of the package's built module; the live loader imports it from its content URL. */
  readonly module: string;
  readonly scopes: readonly PoApiScope[];
  readonly migrations?: PoServerMigrationsManifest;
  /** Service contracts declared in `poServer.provides` across the package's scopes. */
  readonly provides?: readonly string[];
  readonly owners: readonly PoServerBundleOwner[];
  readonly required: boolean;
}

/** Never let a sidecar add an injection or suppress a dependency declared by executable code. */
export function checkServerGraph(
  plugin: PoEffectServerPlugin,
  declaration?: Pick<PoServerBundleEntry, 'packageName' | 'serverGraph' | 'graphError'>,
): void {
  if (declaration?.graphError !== undefined) throw new Error(declaration.graphError);
  const name = plugin.name;
  const graph = declaration?.serverGraph;
  if (graph && (graph.packageName !== name || graph.packageName !== declaration?.packageName))
    throw new Error('server graph package mismatch');
  if (!graph) return;
  for (const level of ['host', 'workspace', 'session'] as const) {
    const node = graph.scopes[level];
    const actual = {
      provides: [...(plugin.provides?.[level] ?? []), ...(plugin.publishes[level] ?? [])],
      injects: plugin.injects[level] ?? [],
    };
    for (const field of ['provides', 'injects'] as const) {
      const declared = new Set(node?.[field] ?? []);
      const ids = new Set(actual[field].map((tag) => tag.po.id));
      if (declared.size !== ids.size || [...ids].some((id) => !declared.has(id)))
        throw new Error(`server graph ${level}.${field} mismatch`);
    }
  }
}
