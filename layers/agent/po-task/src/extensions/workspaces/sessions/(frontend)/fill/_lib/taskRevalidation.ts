import { useEffect, useRef, useState } from 'react';

import type { TaskReadDetail, TaskReadGroup, TaskRelationDirection, WebTask } from '../../../../../../types/webTasks';
import type { taskQueries } from '../../channel/_lib/taskReads';

export type Queries = Pick<ReturnType<typeof taskQueries>, 'list' | 'detail' | 'relations'>;
type Source = TaskReadGroup | TaskRelationDirection;
interface Page {
  queries: Queries;
  source: Source;
  id: number;
  rev: number;
  loaded: number;
  items: WebTask[];
  next?: string;
}

/** Publish only complete cursor chains. A revision invalidates cursors, not displayed rows. */
export function usePageRead(queries: Queries | undefined, rev: number, source: Source, id: number, count: number) {
  const [confirmed, confirm] = useState<Page>();
  const [failure, fail] = useState<{ queries: Queries; rev: number; source: Source; id: number }>();
  const epoch = useRef(0);
  const page =
    confirmed && confirmed.queries === queries && confirmed.source === source && confirmed.id === id
      ? confirmed
      : undefined;
  const failed =
    failure && failure.queries === queries && failure.rev === rev && failure.source === source && failure.id === id;
  const current = page?.rev === rev ? page : undefined;
  const busy = !!queries && count > 0 && !failed && (!current || (!!current.next && current.loaded < count));
  useEffect(() => {
    if (!queries || !busy) return;
    const request = ++epoch.current;
    const next: Page = current
      ? { ...current, items: [...current.items] }
      : { queries, rev, source, id, loaded: 0, items: [] };
    async function read(client: Queries) {
      do {
        const data = await (source === 'blockers' || source === 'dependants'
          ? client.relations(id, source, next.next)
          : client.list(source, next.next, source === 'completed' ? 6 : 20));
        if (request !== epoch.current) return;
        if ('error' in data) {
          fail({ queries: client, rev, source, id });
          return;
        }
        next.items.push(...data.items);
        next.loaded++;
        next.next = data.next;
      } while (next.next && next.loaded < count);
      confirm(next);
    }
    void read(queries).catch(() => {
      if (request === epoch.current) fail({ queries, rev, source, id });
    });
    return () => {
      epoch.current = request + 1;
    };
  }, [queries, busy, current, rev, source, id, count]);
  return { items: page?.items, next: page?.next, busy, failed, retry: () => fail(undefined) };
}

export function useDetailRead(queries: Queries | undefined, rev: number, id: number) {
  const [confirmed, confirm] = useState<{
    queries: Queries;
    id: number;
    rev: number;
    value: TaskReadDetail | 'missing';
  }>();
  const [failure, fail] = useState<{ queries: Queries; id: number; rev: number }>();
  const epoch = useRef(0);
  const detail = confirmed && confirmed.queries === queries && confirmed.id === id ? confirmed : undefined;
  const failed = failure && failure.queries === queries && failure.id === id && failure.rev === rev;
  useEffect(() => {
    if (!queries || !id || failed || detail?.rev === rev) return;
    const request = ++epoch.current;
    void queries
      .detail(id)
      .catch(() => ({ error: 'unavailable' as const }))
      .then((data) => {
        if (request !== epoch.current) return;
        if ('error' in data && data.error !== 'missing') fail({ queries, id, rev });
        else confirm({ queries, id, rev, value: 'task' in data ? data : 'missing' });
      });
    return () => {
      epoch.current = request + 1;
    };
  }, [queries, rev, id, failed, detail]);
  return { detail: detail?.value, failed, retry: () => fail(undefined) };
}
