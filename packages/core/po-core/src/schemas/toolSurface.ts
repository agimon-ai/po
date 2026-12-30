import { defineServiceContract } from './serverScope';

/** Session-scoped arbiter that owns the active Pi tool list. */
export const PO_TOOL_SURFACE_SERVICE = 'po/tool-surface';

/**
 * Narrows the tool list handed to it.
 *
 * `available` is every tool registered with the host. `incoming` is the list
 * produced by the restrictions registered before this one. Return a new list;
 * returning `incoming` unchanged is the no-op.
 */
export type PoToolRestriction = (incoming: readonly string[], available: readonly string[]) => readonly string[];

export interface PoToolSurfaceEntry {
  readonly source: string;
  readonly name: string;
  readonly active: boolean;
  readonly attribution?: { kind: 'mode' | 'domain'; name: string; label?: string };
}
export interface PoToolRestrictionDefinition<TRestriction = PoToolRestriction> {
  /** Package-unique owner label, used for diagnostics and ordering ties. */
  readonly source: string;
  /** Layer that owns this restriction, gated by the kernel when set. */
  readonly layer?: string;
  /** Optional diagnostic metadata for tools this restriction owns, not a second tool registry. */
  readonly controlledTools?: readonly string[];
  readonly attribution?: PoToolSurfaceEntry['attribution'];
  readonly restrict: TRestriction;
  subscribe?(listener: () => void): () => void;
}

export interface PoToolRestrictionHandle {
  /** Swap the restriction in place and reapply, keeping registration order. */
  update(restrict: PoToolRestriction): void;
  /** Drop the restriction and reapply. The previous surface returns by itself. */
  dispose(): void;
}

/**
 * The only writer of the host's active tool list.
 *
 * Owners register a restriction instead of snapshotting and restoring the tool
 * list themselves. Removal is inherent: dropping a restriction recomputes the
 * surface from the full set of registered tools, so no owner has to remember
 * what the list looked like before it started.
 */
export interface PoToolSurfaceService {
  readonly generation: string;
  register(definition: PoToolRestrictionDefinition): PoToolRestrictionHandle;
  /** Recompute and push. Call when the registered tool set itself changed. */
  refresh(): void;
  /** Layers currently active; restrictions owned by other layers stay dormant. */
  setActiveLayers(layers: readonly string[]): void;
  /** The list most recently reconciled with the host. */
  active(): readonly string[];
  /** Applied activation of owner-declared tools, with no executable definitions. */
  inspect(): readonly PoToolSurfaceEntry[];
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

export const PO_TOOL_SURFACE_CONTRACT = defineServiceContract<PoToolSurfaceService>()(PO_TOOL_SURFACE_SERVICE, {
  scope: 'session',
  description: 'Hide or show tools on the model-facing tool surface of a session.',
});
