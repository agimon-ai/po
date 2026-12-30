import { createReadOnlySession, type Session } from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';
import {
  durableTranscriptLane,
  readActivityRun,
  readGroupedTranscriptPage,
  readTranscriptItems,
  readTranscriptPage,
  type TranscriptLane,
} from '@agimon-ai/po-core/piExtensionSupport';
import type {
  ActivityRunPage,
  ActivityRunRequest,
  GroupedTranscriptPage,
  GroupedTranscriptPageRequest,
  TranscriptItemsPage,
  TranscriptItemsRequest,
  TranscriptPage,
  TranscriptPageRequest,
} from '@agimon-ai/po-core/sessionProtocol';
import {
  type PoSessionStorageService,
  SessionIdentityDoc,
  DurableNavigationDoc,
  IdentityHistoryDoc,
  SessionMetadataDoc,
} from '@agimon-ai/po-persist';
import { readSavedExecution } from '@agimon-ai/po-persist/history';

export interface SqliteTranscriptOwnership {
  sessionId: string;
  workspaceRoot: string;
  workspaceId?: string;
  groupingRoot?: string;
}

export async function assertSavedPlacement(
  session: Session,
  sessionId: string,
  context: Context,
  ownership: SqliteTranscriptOwnership,
): Promise<void> {
  if (ownership.sessionId !== sessionId) throw new Error('Saved transcript does not belong to this session');
  const metadata = await session.snapshot(SessionMetadataDoc, context);
  const execution = readSavedExecution(metadata?.execution, ownership.workspaceRoot);
  if (
    metadata?.workspaceRoot !== ownership.workspaceRoot ||
    !execution ||
    (ownership.workspaceId !== undefined && execution.workspaceId !== ownership.workspaceId) ||
    (ownership.groupingRoot !== undefined && execution.groupingRoot !== ownership.groupingRoot)
  )
    throw new Error('Saved transcript does not belong to this workspace');
}

async function withSqliteTranscriptRuntime<T>(
  sessions: PoSessionStorageService,
  sessionId: string,
  context: Context,
  ownership: SqliteTranscriptOwnership | undefined,
  read: (runtime: { sessionId: string; laneName: string; lane: TranscriptLane }) => Promise<T>,
): Promise<T> {
  const storage = await sessions.openReadOnly(sessionId, context);
  const session = createReadOnlySession(storage);
  try {
    const identity = await session.snapshot(SessionIdentityDoc, context);
    if (!identity || identity.id !== sessionId) throw new Error('Saved transcript does not belong to this session');
    if (ownership) await assertSavedPlacement(session, sessionId, context, ownership);
    const navigation = await session.snapshot(DurableNavigationDoc, context);
    const conversationId = navigation?.activeConversationId;
    const metadata = await session.snapshot(SessionMetadataDoc, context);
    const laneName = metadata?.laneName ?? 'main';
    return await read({
      sessionId: identity.id,
      laneName,
      lane:
        conversationId === null || conversationId === undefined
          ? { findEntries: async () => [], readIdentities: async () => undefined }
          : durableTranscriptLane(
              (query, limit, cursor, scanContext) =>
                storage.scanEntries({ conversationId, ...query }, limit, cursor, scanContext),
              (readContext) => session.snapshot(IdentityHistoryDoc, conversationId, readContext),
            ),
    });
  } finally {
    await session.close(context);
  }
}

/** A stored session is read without admitting a writer or updating the schema. */
export async function readSqliteTranscript(
  sessions: PoSessionStorageService,
  sessionId: string,
  request: TranscriptPageRequest,
  context: Context,
  ownership?: SqliteTranscriptOwnership,
  maxBytes?: number,
): Promise<TranscriptPage> {
  return withSqliteTranscriptRuntime(sessions, sessionId, context, ownership, async (runtime) => ({
    ...(await readTranscriptPage(runtime, request, 0, context, maxBytes)),
    revision: 0,
  }));
}

/** Grouped read-only page over a stored session, keeping the same ownership and bounded scan guarantees. */
export async function readGroupedSqliteTranscript(
  sessions: PoSessionStorageService,
  sessionId: string,
  request: GroupedTranscriptPageRequest,
  context: Context,
  ownership?: SqliteTranscriptOwnership,
): Promise<GroupedTranscriptPage> {
  return withSqliteTranscriptRuntime(sessions, sessionId, context, ownership, async (runtime) => ({
    ...(await readGroupedTranscriptPage(runtime, request, 0, context)),
    revision: 0,
  }));
}

/** Turn-aligned item page over a stored session (dormant until clients read items-v1), same ownership guarantees. */
export async function readTranscriptItemsSqlite(
  sessions: PoSessionStorageService,
  sessionId: string,
  request: TranscriptItemsRequest,
  context: Context,
  ownership?: SqliteTranscriptOwnership,
): Promise<TranscriptItemsPage> {
  return withSqliteTranscriptRuntime(sessions, sessionId, context, ownership, async (runtime) => ({
    ...(await readTranscriptItems(runtime, request, 0, context)),
    revision: 0,
  }));
}

/** Omitted middle of a cut activity run in a stored session, paged by its "gap.groupCursor", same ownership guarantees. */
export async function readActivityRunSqlite(
  sessions: PoSessionStorageService,
  sessionId: string,
  request: ActivityRunRequest,
  context: Context,
  ownership?: SqliteTranscriptOwnership,
): Promise<ActivityRunPage> {
  return withSqliteTranscriptRuntime(sessions, sessionId, context, ownership, (runtime) =>
    readActivityRun(runtime, request, 0, context),
  );
}
