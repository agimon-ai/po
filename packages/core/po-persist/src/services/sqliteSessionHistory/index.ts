import {
  createReadOnlySession,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Storage,
} from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';

import type { PoSessionStorageService } from '../../schemas/sessionStorage';
import { SessionIdentityDoc, SessionMetadataDoc } from '../durableSession/docs';

export interface SavedSession {
  id: string;
  name?: string;
  firstMessage: string;
  createdAt: string;
  updatedAt: string;
}

/** A session hidden from History that can still be restored until `purgeAt` (ISO 8601). */
export interface RemovedSession extends SavedSession {
  removedAt: string;
  purgeAt: string;
}

/** Private execution context, never included in the HTTP history summary. */
export interface SavedSessionExecution {
  cwd: string;
  repoRoot: string;
  workspaceId: string;
  groupingRoot: string;
  parentSessionId?: string;
  sessionProvenance?: string;
  interaction?: 'interactive' | 'unattended';
}

export interface SavedSessionRecord {
  summary: SavedSession;
  execution: SavedSessionExecution;
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

export function readSavedExecution(raw: unknown, owner: string): SavedSessionExecution | undefined {
  if (typeof raw !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.cwd !== 'string' ||
    !isAbsolutePath(record.cwd) ||
    typeof record.repoRoot !== 'string' ||
    !isAbsolutePath(record.repoRoot) ||
    record.repoRoot !== owner ||
    typeof record.workspaceId !== 'string' ||
    record.workspaceId === '' ||
    typeof record.groupingRoot !== 'string' ||
    !isAbsolutePath(record.groupingRoot)
  )
    return undefined;
  if (record.parentSessionId !== undefined && typeof record.parentSessionId !== 'string') return undefined;
  if (record.sessionProvenance !== undefined && typeof record.sessionProvenance !== 'string') return undefined;
  if (record.interaction !== undefined && record.interaction !== 'interactive' && record.interaction !== 'unattended')
    return undefined;
  return {
    cwd: record.cwd,
    repoRoot: record.repoRoot,
    workspaceId: record.workspaceId,
    groupingRoot: record.groupingRoot,
    ...(typeof record.parentSessionId === 'string' ? { parentSessionId: record.parentSessionId } : {}),
    ...(typeof record.sessionProvenance === 'string' ? { sessionProvenance: record.sessionProvenance } : {}),
    ...(record.interaction === undefined ? {} : { interaction: record.interaction }),
  };
}

/** The oldest user message of one conversation's fork-aware history older than `before`, read only up to it. */
async function firstUserEntry(
  storage: Storage,
  conversationId: ConversationId,
  before: EntryId | undefined,
): Promise<{ id: EntryId; message: NonNullable<EntryRecord['model']>[number] } | undefined> {
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanEntries(
      { conversationId, order: 'ascending', ...(before === undefined ? {} : { maxEntryId: (before - 1) as EntryId }) },
      100,
      cursor,
      context,
    );
    for (const entry of page.items) {
      const message = entry.model?.find((item) => item.role === 'user');
      if (message) return { id: entry.id, message };
    }
    cursor = page.next;
  } while (cursor);
  return undefined;
}

/** Skip journals by index metadata before opening them. Only matching, readable records count. */
export interface SavedSessionWindow {
  limit: number;
  include(id: string, updatedAt: number): boolean;
  matches?(summary: SavedSession): boolean;
}
/**
 * Lists the stored sessions the injected storage holds, read-only. One file that cannot be read is
 * skipped and handed to `onUnreadable`, so it never empties the rest of the history.
 */
export async function listSavedSessionRecords(
  sessions: PoSessionStorageService,
  workspaceRoot: string,
  activeSessionIds: ReadonlySet<string>,
  workspaceId?: string,
  onUnreadable?: (sessionId: string, error: unknown) => void,
  window?: SavedSessionWindow,
): Promise<SavedSessionRecord[]> {
  const result: SavedSessionRecord[] = [];
  // File times can have sub-millisecond precision. Order by the exact milliseconds exposed in summaries.
  const entries = [...(await sessions.list(context))].sort(
    (a, b) =>
      Math.trunc(b.updatedAt) - Math.trunc(a.updatedAt) ||
      (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0),
  );
  for (const { sessionId: id, updatedAt } of entries) {
    if (window && result.length >= window.limit) break;
    if (activeSessionIds.has(id) || (window && !window.include(id, Math.trunc(updatedAt)))) continue;
    let storage: Storage;
    try {
      storage = await sessions.openReadOnly(id, context);
    } catch (error) {
      onUnreadable?.(id, error);
      continue;
    }
    const session = createReadOnlySession(storage);
    try {
      const identity = await session.snapshot(SessionIdentityDoc, context);
      if (!identity || identity.id !== id) throw new Error('Durable session identity mismatch');
      const metadata = await session.snapshot(SessionMetadataDoc, context);
      if (!metadata?.workspaceRoot) continue;
      const execution = readSavedExecution(metadata.execution, metadata.workspaceRoot);
      if (
        !execution ||
        execution.groupingRoot !== workspaceRoot ||
        (workspaceId && execution.workspaceId !== workspaceId)
      )
        continue;
      let first: Awaited<ReturnType<typeof firstUserEntry>>;
      let conversationCursor: Cursor | undefined;
      do {
        const conversations = await storage.scanConversations({}, 100, conversationCursor, context);
        for (const conversation of conversations.items) {
          // A task owns a child's conversation; the session's own history is its ownerless ones.
          if (conversation.owner) continue;
          first = (await firstUserEntry(storage, conversation.id, first?.id)) ?? first;
        }
        conversationCursor = conversations.next;
      } while (conversationCursor);
      const content = first?.message.content;
      const firstMessage =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
                .filter((part) => part.type === 'text')
                .map((part) => part.text)
                .join('\n')
            : '';
      const summary: SavedSession = {
        id,
        ...(metadata.name ? { name: metadata.name } : {}),
        firstMessage,
        createdAt: new Date(identity.createdAt).toISOString(),
        updatedAt: new Date(updatedAt).toISOString(),
      };
      if (!window?.matches || window.matches(summary)) result.push({ summary, execution });
    } catch (error) {
      onUnreadable?.(id, error);
    } finally {
      await session.close(context);
    }
  }
  return result;
}

/** Public summaries do not expose private execution metadata. */
export async function listSavedSessions(
  sessions: PoSessionStorageService,
  workspaceRoot: string,
  activeSessionIds: ReadonlySet<string>,
  workspaceId?: string,
  onUnreadable?: (sessionId: string, error: unknown) => void,
  window?: SavedSessionWindow,
): Promise<SavedSession[]> {
  return (
    await listSavedSessionRecords(sessions, workspaceRoot, activeSessionIds, workspaceId, onUnreadable, window)
  ).map((record) => record.summary);
}
