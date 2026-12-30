import { useEffect, useState } from 'react';

import type { TaskReadGroup, TaskRelationDirection } from '../../../../../../types/webTasks';
import type { TasksSession } from '../../channel/_lib/tasksModel';
import { createTaskQueries } from '../../channel/_lib/tasksStore.native';
import type { TaskNavigation } from './taskNavigation';
import { useDetailRead, usePageRead } from './taskRevalidation';

type Group = TaskReadGroup | TaskRelationDirection;

export function useTaskPages(sessionId: string, graph: TasksSession, nav: TaskNavigation | null, taskId?: number) {
  const route = nav?.route.kind;
  const expanded = nav?.route.expanded ?? [];
  const [client, setClient] = useState<ReturnType<typeof createTaskQueries>>();
  const enabled = !!nav && !!graph.capabilities && !!graph.generation;
  useEffect(() => {
    if (!enabled) return;
    const query = createTaskQueries(sessionId);
    let live = true;
    queueMicrotask(() => {
      if (live) setClient(query);
    });
    return () => {
      live = false;
      query.dispose();
      setClient(undefined);
    };
  }, [sessionId, enabled]);
  const queries = enabled ? client : undefined;
  function key(group: Group) {
    return group === 'blockers' || group === 'dependants' ? group + ':' + taskId : group;
  }
  function count(group: Group, visible: boolean) {
    return visible ? 1 + expanded.filter((name) => name === key(group)).length : 0;
  }
  const { rev } = graph;
  const pages = {
    active: usePageRead(queries, rev, 'active', 0, count('active', route === 'list' || route === 'history')),
    completed: usePageRead(queries, rev, 'completed', 0, count('completed', route === 'history')),
    recurring: usePageRead(queries, rev, 'recurring', 0, count('recurring', route === 'recurring')),
    blockers: usePageRead(queries, rev, 'blockers', taskId ?? 0, count('blockers', !!taskId)),
    dependants: usePageRead(queries, rev, 'dependants', taskId ?? 0, count('dependants', !!taskId)),
  };
  const { detail, failed, retry } = useDetailRead(queries, rev, taskId ?? 0);
  return {
    page: (group: Group) => pages[group],
    more: (group: Group) => {
      if (pages[group].failed) pages[group].retry();
      else nav?.update({ expanded: [...expanded, key(group)] });
    },
    selected: typeof detail === 'object' ? detail.task : failed ? 'unavailable' : detail,
    detailFailed: failed,
    retryDetail: retry,
  };
}
