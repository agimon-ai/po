import type { SavedSession, SavedSessionWindow } from '@agimon-ai/po-core/history';

import { json } from './headlessServerHttp';
import type { HeadlessRequestScope, HeadlessRequestState } from './headlessServerState';

export interface HistoryWindow extends SavedSessionWindow {
  containerQuery?: string;
}

/** Older clients request the complete list. Paged clients use descending time, then ascending id. */
export async function sendHistory(
  scope: HeadlessRequestScope,
  read: (window?: HistoryWindow) => Promise<SavedSession[]>,
  resumeSource?: HeadlessRequestState,
): Promise<void> {
  const { response, url } = scope;
  const params = url.searchParams;
  const visible = (id: string) => !scope.relay || scope.reaches(id);
  if (!params.has('limit') && !params.has('cursor') && !params.has('q')) {
    const sessions = await read();
    json(response, 200, { sessions: scope.relay ? sessions.filter((row) => visible(row.id)) : sessions });
    return;
  }
  // A dormant rail entry is reopened from the sidebar, not resumed from saved history.
  const dormant = new Set(resumeSource?.dormant().map((record) => record.sessionId));
  const limit = Number(params.get('limit') ?? 25);
  const cursor = params.get('cursor');
  const key = cursor === null ? null : /^(-?[0-9]+):([A-Za-z0-9_-]+)$/u.exec(cursor);
  const time = Number(key?.[1]);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    (cursor !== null && (!key || !Number.isSafeInteger(time)))
  ) {
    json(response, 400, { error: 'Invalid session history page.' });
    return;
  }
  const needle = params.get('q')?.trim().toLowerCase() ?? '';
  const include = (id: string, updatedAt: number) =>
    visible(id) &&
    !dormant.has(id) &&
    resumeSource?.options.headlessHub.session(id) === undefined &&
    (!key || updatedAt < time || (updatedAt === time && id > key[2]));
  const matches = (row: SavedSession) =>
    !needle || (row.name ?? '').toLowerCase().includes(needle) || row.firstMessage.toLowerCase().includes(needle);
  // Ask for one extra match, never a count. A relay's visibility predicate must run before the limit.
  const forwarded = new URLSearchParams({ limit: String(limit + 1) });
  if (cursor) forwarded.set('cursor', cursor);
  if (needle) forwarded.set('q', needle);
  const rows = await read({
    limit: limit + 1,
    include,
    matches,
    ...(!scope.relay && limit < 100 ? { containerQuery: '?' + forwarded.toString() } : {}),
  });
  // Removal lists and legacy providers can return all rows. Recheck reachability after the read too.
  const ordered = rows
    .filter((row) => include(row.id, Date.parse(row.updatedAt)) && matches(row))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sessions = ordered.slice(0, limit);
  const last = sessions.at(-1);
  const nextCursor = last && ordered.length > limit ? `${Date.parse(last.updatedAt)}:${last.id}` : undefined;
  json(response, 200, { sessions, nextCursor });
}
