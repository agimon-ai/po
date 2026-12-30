import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type { TaskReadGroup, TaskRelationDirection, WebTask } from '../../../../../../types/webTasks';
import type { useTaskNavigation } from './taskNavigation';
import { usePageRead, type Queries } from './taskRevalidation';
import { Loading, ReadError } from './TaskRows';

export type Navigation = NonNullable<ReturnType<typeof useTaskNavigation>>;
export type { Queries };

/** Restore previously revealed pages from the owning session's revision cache. */
export function TaskPages({
  queries,
  rev,
  nav,
  source,
  fallback,
  children,
}: {
  rev: number;
  queries?: Queries;
  nav: Navigation;
  source: TaskReadGroup | TaskRelationDirection;
  fallback: WebTask[];
  children: (rows: WebTask[]) => ReactNode;
}) {
  const t = useT();
  const { route } = nav;
  const id = 'taskId' in route ? route.taskId : 0;
  const expanded = route.expanded ?? [];
  const count = 1 + expanded.filter((name) => name === source).length;
  const page = usePageRead(queries, rev, source, id, count);
  const items = queries ? (page.items ?? []) : fallback;
  return (
    <>
      {items.length > 0 && children(items)}
      {queries &&
        (page.failed ? (
          <ReadError stale={!!page.items} retry={page.retry} />
        ) : !page.items ? (
          <Loading />
        ) : page.next ? (
          <Button
            className="min-h-11 w-full"
            aria-busy={page.busy}
            disabled={page.busy}
            onClick={() => nav.update({ expanded: [...expanded, source] })}
          >
            {t('task.ui.journey.showMore', 'Show more')}
          </Button>
        ) : null)}
    </>
  );
}
