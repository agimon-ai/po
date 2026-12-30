import type { WebPluginSlotProps, TransientTab } from '@agimon-ai/po-core/web';
import { createElement, useEffect, useMemo } from 'react';

import { TASKS_CHANNEL_TYPE } from '../../../../../../types/webTasks';
import {
  createTaskNavigation,
  TaskNavigationContext,
  taskRouteStack,
  type TaskRoute,
} from '../../fill/_lib/taskNavigation';

/** The host supplies the owning session even when Activity has closed. */
export function createTasksTab(subscribe: (sessionId: string) => () => void) {
  function tasksTab(initial: TaskRoute = { kind: 'list' }): TransientTab {
    return build(initial);
  }
  function restore(state: unknown): TransientTab {
    if (
      !state ||
      typeof state !== 'object' ||
      !('sessionId' in state) ||
      typeof state.sessionId !== 'string' ||
      !('stack' in state)
    )
      return tasksTab();
    return build(taskRouteStack(state.stack), state.sessionId);
  }
  function build(initial: TaskRoute | TaskRoute[], owner?: string): TransientTab {
    let navigation: ReturnType<typeof createTaskNavigation> | undefined;
    function start(sessionId: string) {
      const reset = navigation || (owner !== undefined && sessionId !== owner);
      return createTaskNavigation(sessionId, reset ? { kind: 'list' } : initial, () => tab);
    }
    function TasksPanel(props: WebPluginSlotProps) {
      const { sessionId, holdSessionChannelTypes } = props;
      useEffect(() => {
        if (!sessionId) return;
        const release = holdSessionChannelTypes?.(sessionId, [TASKS_CHANNEL_TYPE]);
        const unsubscribe = subscribe(sessionId);
        return () => {
          unsubscribe();
          release?.();
        };
      }, [sessionId, holdSessionChannelTypes]);
      // Older hosts may mount panels without invoking the tab lifecycle.
      const navigationForPanel = useMemo(() => {
        if (!sessionId) return null;
        if (navigation?.sessionId === sessionId) return navigation;
        return start(sessionId);
      }, [sessionId]);
      if (!navigationForPanel || props.surfaceVisible === false) return null;
      return createElement(
        TaskNavigationContext.Provider,
        { value: navigationForPanel },
        props.renderSlot('activity.tasks'),
      );
    }
    const tab: TransientTab = {
      id: 'po-task-list',
      activityOwner: { name: 'tasks', factory: tasksTab },
      handoffState: () => navigation && { sessionId: navigation.sessionId, stack: navigation.handoffStack() },
      replaceOnOpen: true,
      onOpen(sessionId) {
        if (navigation?.sessionId !== sessionId) {
          navigation = start(sessionId);
        }
      },
      label: 'Tasks',
      translateLabel: (t) => t('task.activityGroup.label', 'Tasks'),
      panel: TasksPanel,
    };
    return tab;
  }
  return Object.assign(tasksTab, { restore });
}
