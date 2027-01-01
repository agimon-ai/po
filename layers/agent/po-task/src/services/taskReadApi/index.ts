import type { PoApi, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import type { TaskReadError, TaskReadPage, TaskReadDetail } from '../../types/webTasks';
import type { TaskProjection } from '../taskProjection';

type ReadGraph = () => Promise<TaskProjection | undefined>;
const headers = { 'cache-control': 'private, no-store' };
function failure(error: TaskReadError) {
  return Response.json(
    { error },
    { headers, status: { missing: 404, invalid: 400, stale_cursor: 409, unavailable: 503 }[error] },
  );
}

export function createTaskHandler(read: ReadGraph, options?: { includeSummary: boolean }) {
  let closed = false;
  return {
    close() {
      closed = true;
    },
    async fetch(request: Pick<Request, 'url' | 'method'>): Promise<Response> {
      const { pathname, searchParams: q } = new URL(request.url);
      const match = /^\/tasks(?:\/([1-9]\d*)(\/relations)?)?$/.exec(pathname);
      if (!match || request.method !== 'GET') return failure('invalid');
      const id = Number(match[1] ?? 0);
      const detail = id && !match[2];
      const keys = detail ? [] : [id ? 'direction' : 'group', 'limit', 'cursor'];
      for (const key of q.keys()) if (!keys.includes(key) || q.getAll(key).length !== 1) return failure('invalid');
      const raw = q.get('limit') ?? '20';
      const limit = Number(raw);
      const cursor = q.get('cursor');
      const group = q.get('group');
      const direction = q.get('direction');
      if (
        !Number.isSafeInteger(id) ||
        !/^([1-9]|[1-4][0-9]|50)$/.test(raw) ||
        (cursor !== null && !/^[1-9]\d{0,9}\.[a-f0-9]{64}$/.test(cursor)) ||
        (!id && group !== 'active' && group !== 'completed' && group !== 'recurring') ||
        (match[2] && direction !== 'blockers' && direction !== 'dependants')
      )
        return failure('invalid');
      if (closed) return failure('unavailable');
      const graph = await read();
      if (!graph || closed) return failure('unavailable');
      const { generation, rev, coverage } = graph;
      const task = graph.byId.get(id);
      if (id && !task) return failure('missing');
      if (detail && task)
        return Response.json(
          {
            generation,
            rev,
            coverage,
            task: graph.view(task, 'detail'),
            blockerCount: graph.blockers.get(id)!.length,
            dependantCount: graph.dependants.get(id)?.length ?? 0,
          } satisfies TaskReadDetail,
          { headers },
        );
      const rows = group === 'active' || group === 'completed' || group === 'recurring' ? graph[group] : undefined;
      const related = (direction === 'blockers' ? graph.blockers : graph.dependants).get(id) ?? [];
      const total = rows?.length ?? related.length;
      const token = (index: number) =>
        index + '.' + sha256(JSON.stringify([generation, rev, group, id, direction, index]));
      const offset = cursor ? Number(cursor.split('.')[0]) : 0;
      if (cursor && (cursor !== token(offset) || offset >= total)) return failure('stale_cursor');
      const end = offset + limit;
      const items = (
        rows ? rows.slice(offset, end) : related.slice(offset, end).map((key) => graph.byId.get(key)!)
      ).map((row) => graph.view(row));
      return Response.json(
        {
          generation,
          rev,
          coverage,
          items,
          total,
          ...(options?.includeSummary && group === 'active' && !cursor ? { summary: graph.summary } : {}),
          ...(end < total ? { next: token(end) } : {}),
        } satisfies TaskReadPage,
        { headers },
      );
    },
  } satisfies PoApiHandler;
}
export function createTaskApi(read: ReadGraph): PoApi {
  return { basePath: 'task', start: () => createTaskHandler(read, { includeSummary: true }) };
}
