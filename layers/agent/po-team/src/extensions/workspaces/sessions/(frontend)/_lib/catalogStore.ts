import { defineSessionStore, type ContextActionRunContext, type TransientTab } from '@agimon-ai/po-core/web';

import {
  SUBAGENT_CATALOG_TYPE,
  type SubagentCatalogAgent,
  type SubagentCatalogPayload,
} from '../../../../../types/webSubagents';
import { fetchCatalog } from './catalog';

/** One session's catalog: what the hub last reported plus what the drawer is doing with it. */
export interface CatalogSession {
  cwd: string;
  agents: SubagentCatalogAgent[];
  models: string[];
  warning: string | undefined;
  loading: boolean;
  requestId: number;
  /** True while the launcher dialog is shown in the subagents tab. */
  open: boolean;
  /** Increments on each openCatalog call so re-entry while already open remounts the launcher with fresh context. */
  openId: number;
  /** Task text carried from the surface that opened the launcher. */
  task: string;
}

export const catalog = defineSessionStore<CatalogSession>({
  cwd: '',
  agents: [],
  models: [],
  warning: undefined,
  loading: false,
  requestId: 0,
  open: false,
  openId: 0,
  task: '',
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function openCatalog(sessionId: string, task = ''): void {
  catalog.update(sessionId, (current) => ({ ...current, open: true, openId: current.openId + 1, task }));
}

/** Opens the Team picker with context supplied by another installed plugin. */
export function openAgentCatalogForContext(context: ContextActionRunContext, tab: () => TransientTab): void {
  if (context.sessionId === null) return;
  openCatalog(context.sessionId, context.item.content);
  context.openTransientTab(tab());
}

export function closeCatalog(sessionId: string): void {
  catalog.update(sessionId, (current) => ({ ...current, open: false, task: '' }));
}

/** Each drawer opening owns one request and cancels it when the drawer leaves. */
export function loadCatalog(sessionId: string): () => void {
  const controller = new AbortController();
  const requestId = catalog.select(catalog.store.state, sessionId).requestId + 1;
  catalog.update(sessionId, (current) => ({ ...current, requestId, loading: true, warning: undefined }));
  const isCurrent = (): boolean =>
    !controller.signal.aborted && catalog.store.state[sessionId]?.requestId === requestId;
  void fetchCatalog(sessionId, controller.signal)
    .then((payload) => {
      if (isCurrent()) subagentCatalogChannel.apply(sessionId, payload);
    })
    .catch((error: unknown) => {
      if (isCurrent())
        catalog.update(sessionId, (current) => ({
          ...current,
          warning: error instanceof Error ? error.message : String(error),
        }));
    })
    .finally(() => {
      if (isCurrent()) catalog.update(sessionId, (current) => ({ ...current, loading: false }));
    });
  return () => {
    if (isCurrent()) catalog.update(sessionId, (current) => ({ ...current, loading: false }));
    controller.abort();
  };
}

/** The plugin's catalog channel: 'subagent_catalog' payloads into the store; the drawer's own state survives a refresh. */
export const subagentCatalogChannel = catalog.channel<SubagentCatalogPayload>({
  channel: SUBAGENT_CATALOG_TYPE,
  parse(input) {
    if (!isRecord(input) || typeof input.cwd !== 'string' || !Array.isArray(input.agents)) return null;
    const models = Array.isArray(input.models) ? input.models.filter((m): m is string => typeof m === 'string') : [];
    return {
      cwd: input.cwd,
      agents: input.agents.filter(isRecord) as unknown as SubagentCatalogAgent[],
      models,
      ...(typeof input.warning === 'string' ? { warning: input.warning } : {}),
    };
  },
  reduce(current, payload) {
    return {
      ...current,
      cwd: payload.cwd,
      agents: payload.agents,
      models: payload.models,
      warning: payload.warning,
    };
  },
});
