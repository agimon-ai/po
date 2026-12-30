import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import { PO_MODE_CATALOG_CONTRACT } from '../../schemas/mode';
import type { ModeCatalogSnapshot } from '../../schemas/mode';
import { PO_TRANSITION_CONTRACT } from '../../schemas/transition';

const MODE_RELOAD_HANDOFF_SYMBOL = Symbol.for('@agimon-ai/po.mode-reload-handoff.v1');
const MODE_RELOAD_HANDOFF_TTL_MS = 60_000;

interface StoredModeReloadHandoff {
  readonly token: string;
  readonly sessionId: string;
  readonly transitionHostGeneration: string;
  readonly operationId: string;
  readonly catalogHostGeneration: string;
  readonly snapshot: ModeCatalogSnapshot;
  readonly expiresAt: number;
}

interface ModeReloadHandoffRegistry {
  readonly records: Map<string, StoredModeReloadHandoff>;
}

export interface ModeReloadHandoffHandle {
  discard(): boolean;
}

interface ModeReloadHandoffGlobal {
  [MODE_RELOAD_HANDOFF_SYMBOL]?: ModeReloadHandoffRegistry;
}

function reloadHandoffRegistry(): ModeReloadHandoffRegistry {
  const globalRegistry = globalThis as ModeReloadHandoffGlobal;
  const existing = globalRegistry[MODE_RELOAD_HANDOFF_SYMBOL];
  if (existing) return existing;
  const created: ModeReloadHandoffRegistry = { records: new Map() };
  globalRegistry[MODE_RELOAD_HANDOFF_SYMBOL] = created;
  return created;
}

function pruneExpiredReloadHandoffs(now = Date.now()): void {
  for (const [sessionId, handoff] of reloadHandoffRegistry().records) {
    if (handoff.expiresAt <= now) reloadHandoffRegistry().records.delete(sessionId);
  }
}

export function prepareModeReloadHandoff(
  scope: Pick<PoServerScopeService, 'resolve'>,
  sessionId: string,
  transitionHostGeneration: string,
  operationId: string,
  snapshot: ModeCatalogSnapshot | undefined,
): ModeReloadHandoffHandle | undefined {
  if (!snapshot?.modes.some(({ state }) => state.activation === 'active' || state.activation === 'activating')) {
    return undefined;
  }
  const coordinator = scope.resolve(PO_TRANSITION_CONTRACT);
  const catalog = scope.resolve(PO_MODE_CATALOG_CONTRACT);
  if (
    !coordinator ||
    coordinator.hostGeneration !== transitionHostGeneration ||
    !catalog ||
    catalog.generation !== snapshot.hostGeneration
  ) {
    throw new Error('Mode reload handoff became stale before reload.');
  }

  pruneExpiredReloadHandoffs();
  const token = `mode-reload:${crypto.randomUUID()}`;
  const record: StoredModeReloadHandoff = {
    token,
    sessionId,
    transitionHostGeneration,
    operationId,
    catalogHostGeneration: snapshot.hostGeneration,
    snapshot: structuredClone(snapshot),
    expiresAt: Date.now() + MODE_RELOAD_HANDOFF_TTL_MS,
  };
  reloadHandoffRegistry().records.set(sessionId, record);

  return {
    discard() {
      const current = reloadHandoffRegistry().records.get(sessionId);
      if (current?.token !== token) return false;
      return reloadHandoffRegistry().records.delete(sessionId);
    },
  };
}

export function discardModeReloadHandoff(sessionId: string): boolean {
  pruneExpiredReloadHandoffs();
  return reloadHandoffRegistry().records.delete(sessionId);
}

export function consumeModeReloadHandoff(sessionId: string): ModeCatalogSnapshot | undefined {
  pruneExpiredReloadHandoffs();
  const handoff = reloadHandoffRegistry().records.get(sessionId);
  if (!handoff) return undefined;
  reloadHandoffRegistry().records.delete(sessionId);
  if (
    handoff.sessionId !== sessionId ||
    handoff.snapshot.hostGeneration !== handoff.catalogHostGeneration ||
    !handoff.transitionHostGeneration ||
    !handoff.operationId
  ) {
    return undefined;
  }
  return structuredClone(handoff.snapshot);
}
