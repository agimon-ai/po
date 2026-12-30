import type { TransientTab } from '@agimon-ai/po-core/web';
import { createContext, useContext, useSyncExternalStore } from 'react';

interface Position {
  expanded?: string[];
  offset?: number;
  focus?: string;
}
export type TaskRoute = Position &
  ({ kind: 'list' | 'history' | 'recurring' } | { kind: 'detail' | 'runReturn'; taskId: number });

/** Copy only plain route fields, never objects from the retired module. */
export function taskRouteStack(value: unknown): TaskRoute[] {
  const fallback: TaskRoute[] = [{ kind: 'list' }];
  if (!Array.isArray(value) || !value.length) return fallback;
  const routes: TaskRoute[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return fallback;
    const { kind, taskId, expanded, offset, focus } = entry;
    const position: Position = {};
    if (expanded !== undefined) {
      if (!Array.isArray(expanded) || ![...expanded].every((key) => typeof key === 'string')) return fallback;
      position.expanded = [...expanded];
    }
    if (offset !== undefined) {
      if (!Number.isFinite(offset)) return fallback;
      position.offset = offset;
    }
    if (focus !== undefined) {
      if (typeof focus !== 'string') return fallback;
      position.focus = focus;
    }
    if (kind === 'detail' || kind === 'runReturn') {
      if (!Number.isSafeInteger(taskId) || taskId <= 0) return fallback;
      routes.push({ kind, taskId, ...position });
    } else if (kind === 'list' || kind === 'history' || kind === 'recurring') {
      routes.push({ kind, ...position });
    } else return fallback;
  }
  return routes;
}

/** Owned by the transient tab, so a run can return after the sheet unmounts. */
export function createTaskNavigation(
  sessionId: string,
  initial: TaskRoute | TaskRoute[],
  returnTab: () => TransientTab,
) {
  const listeners = new Set<() => void>();
  let stack = Array.isArray(initial) ? taskRouteStack(initial) : [initial];
  function publish() {
    for (const listener of listeners) listener();
  }
  return {
    sessionId,
    returnTab,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => stack,
    handoffStack: () => taskRouteStack(stack),
    push(route: TaskRoute) {
      const index = stack.findIndex(
        (entry) =>
          entry.kind === route.kind && (!('taskId' in route) || ('taskId' in entry && entry.taskId === route.taskId)),
      );
      stack = index < 0 ? [...stack, route] : stack.slice(0, index + 1);
      publish();
    },
    back() {
      if (stack.length <= 1) return false;
      stack = stack.slice(0, -1);
      publish();
      return true;
    },
    update(patch: Position) {
      const current = stack[stack.length - 1]!;
      const next = { ...current, ...patch };
      if (next.focus === current.focus && next.offset === current.offset && next.expanded === current.expanded) return;
      stack = [...stack.slice(0, -1), next];
      publish();
    },
  };
}
export const TaskNavigationContext = createContext<ReturnType<typeof createTaskNavigation> | null>(null);
const noSubscription = () => () => {};
const noRoutes = () => null;
export function useTaskNavigation(sessionId: string | null) {
  const context = useContext(TaskNavigationContext);
  const nav = context?.sessionId === sessionId ? context : null;
  const stack = useSyncExternalStore<TaskRoute[] | null>(
    nav?.subscribe ?? noSubscription,
    nav?.snapshot ?? noRoutes,
    nav?.snapshot ?? noRoutes,
  );
  return nav && stack ? { ...nav, route: stack[stack.length - 1]!, depth: stack.length } : null;
}
export type TaskNavigation = NonNullable<ReturnType<typeof useTaskNavigation>>;
