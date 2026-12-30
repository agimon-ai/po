import type { SlotDeclaration, TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';

import type { WebTask } from '../../../../../../types/webTasks';

export interface TaskRunTarget {
  sessionId: string;
  runId?: string;
  identity?: string;
  anchor?: { eventId?: string; kind: 'live' | 'result' | 'failure' };
  returnTab?: TransientTab;
  taskContext?: { taskRef: string; title: string; followUpDraft: string };
}
export type RunResolution =
  | { state: 'available'; tab: TransientTab; section?: 'live' | 'result' | 'failure' }
  | { state: 'missing' | 'unavailable' };

/**
 * po-team's `subagents.open-run` slot, declared by duck type. A web plugin can't
 * import another feature package, so this mirrors the owner's shape.
 */
interface SubagentOpenRunAction {
  version: 1;
  resolveRun?(target: TaskRunTarget, signal: AbortSignal): Promise<RunResolution>;
  createTab(input: { sessionId: string; identity: string }): TransientTab | undefined;
}

const subagentOpenRunSlot: SlotDeclaration<SubagentOpenRunAction> = {
  slot: 'subagents.open-run',
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const action = input as Partial<SubagentOpenRunAction>;
    return action.version === 1 &&
      typeof action.createTab === 'function' &&
      (action.resolveRun === undefined || typeof action.resolveRun === 'function')
      ? (action as SubagentOpenRunAction)
      : null;
  },
};

/** po-team's open action when the plugin contributes it for this session. */
export function subagentOpenRun(props: WebPluginSlotProps): SubagentOpenRunAction | undefined {
  return props.sessionId !== null ? props.slotData?.(subagentOpenRunSlot)?.[0]?.data : undefined;
}

type FrontendLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'none';

const LOG_LEVEL_ORDER: Readonly<Record<FrontendLogLevel, number>> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  none: 70,
};

const GLOBAL_LOG_LEVEL_KEY = '__PO_LOG_LEVEL__';

function parseFrontendLogLevel(value: unknown): FrontendLogLevel | undefined {
  if (typeof value !== 'string') return undefined;
  switch (value.trim().toLowerCase()) {
    case 'trace':
    case 'all':
      return 'trace';
    case 'debug':
      return 'debug';
    case 'info':
      return 'info';
    case 'warn':
    case 'warning':
      return 'warn';
    case 'error':
      return 'error';
    case 'fatal':
      return 'fatal';
    case 'none':
    case 'silent':
    case 'off':
      return 'none';
    default:
      return undefined;
  }
}

declare const __DEV__: boolean | undefined;
function defaultFrontendLogLevel(): FrontendLogLevel {
  const configured = parseFrontendLogLevel((globalThis as Record<string, unknown>)[GLOBAL_LOG_LEVEL_KEY]);
  if (configured !== undefined) return configured;
  return typeof __DEV__ === 'boolean' && __DEV__ ? 'debug' : 'info';
}

function emitLeveledDiagnostic(level: Exclude<FrontendLogLevel, 'none'>, message: string): void {
  if (LOG_LEVEL_ORDER[level] < LOG_LEVEL_ORDER[defaultFrontendLogLevel()]) return;
  const sink = (
    globalThis as {
      console?: Partial<Record<'debug' | 'info' | 'warn' | 'error' | 'log', (...args: unknown[]) => void>>;
    }
  ).console;
  if (!sink) return;
  const method =
    level === 'error' || level === 'fatal'
      ? (sink.error ?? sink.warn ?? sink.log)
      : level === 'warn'
        ? (sink.warn ?? sink.log)
        : level === 'info'
          ? (sink.info ?? sink.log)
          : (sink.debug ?? sink.log);
  if (typeof method === 'function') method.call(sink, message);
}

export function reportRunResolutionError(error: unknown): void {
  if (typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError') return;
  // Rejections can contain private run data. Report only the operation that failed.
  emitLeveledDiagnostic('error', '[po-task] Failed to resolve subagent run');
}

export function useResolvedRun(
  host: WebPluginSlotProps,
  sessionId: string | null,
  returnTab: (() => TransientTab) | undefined,
  task: WebTask | undefined,
  draft: string,
  latest = false,
) {
  const action = subagentOpenRun(host);
  const { runId, identity } = task?.delegation ?? {};
  const id = task?.id;
  const title = task?.subject;
  const kind = task?.status === 'failed' ? 'failure' : latest || task?.status === 'completed' ? 'result' : 'live';
  const key = JSON.stringify([sessionId, runId, identity, id, title, kind, draft]);
  const [resolved, setResolved] = useState<{
    key: string;
    action: typeof action;
    returnTab: typeof returnTab;
    tab: TransientTab;
  }>();
  useEffect(() => {
    if (!sessionId || !returnTab || !action?.resolveRun || (!runId && !identity) || !id || title === undefined) return;
    const controller = new AbortController();
    void action
      .resolveRun(
        {
          sessionId,
          runId,
          identity,
          returnTab: returnTab(),
          anchor: { kind },
          taskContext: { taskRef: '#' + id, title, followUpDraft: draft },
        },
        controller.signal,
      )
      .then(
        (result) => {
          if (controller.signal.aborted) return;
          setResolved(result.state === 'available' ? { key, action, returnTab, tab: result.tab } : undefined);
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          reportRunResolutionError(error);
          setResolved(undefined);
        },
      );
    return () => controller.abort();
  }, [sessionId, action, runId, identity, kind, id, title, draft, returnTab, key]);
  return resolved?.key === key && resolved.action === action && resolved.returnTab === returnTab
    ? resolved.tab
    : undefined;
}
