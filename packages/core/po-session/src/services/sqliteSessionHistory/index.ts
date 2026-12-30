import { createReadOnlySession, type Session, type Storage } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import {
  PO_CONTEXT_ENTRY_TYPE,
  readProjectedSelection,
  type ContextProjection,
} from '@agimon-ai/po-core/contextProjection';
import { findNewestDurableEntry } from '@agimon-ai/po-core/piExtensionSupport';
import {
  readChildRunSummaries,
  readStoredSessionOriginFromSession,
  type PoSessionStorageService,
  type PoStoredSessionOrigin,
} from '@agimon-ai/po-core/platform';
import { DurableNavigationDoc, SessionIdentityDoc } from '@agimon-ai/po-persist';
import type { Path } from 'effect';

import { assertSavedPlacement, type SqliteTranscriptOwnership } from '../sqliteTranscriptReader';
/**
 * The selection a stored session last projected into its active conversation, read-only. The newest valid
 * projection wins even when it names no profile: that absence is the saved answer, not a gap to fill from
 * an older projection. A fork reads its own history, not the abandoned tail of its source.
 */
export async function readSavedSelection(
  sessions: PoSessionStorageService,
  sessionId: string,
): Promise<ContextProjection['selection'] | undefined> {
  const storage = await sessions.openReadOnly(sessionId, context);
  const session = createReadOnlySession(storage);
  try {
    const identity = await session.snapshot(SessionIdentityDoc, context);
    if (!identity || identity.id !== sessionId) throw new Error('Durable session identity mismatch');
    return await readActiveSelection(session, storage);
  } finally {
    await session.close(context);
  }
}

/** Validate ownership once for both the origin and the active conversation. */
export async function readResumeMetadata(
  sessions: PoSessionStorageService,
  sessionId: string,
  path: Pick<Path.Path, 'basename' | 'dirname' | 'isAbsolute' | 'resolve'>,
  ownership?: SqliteTranscriptOwnership,
): Promise<{
  readonly selection: ContextProjection['selection'] | undefined;
  readonly origin: PoStoredSessionOrigin;
}> {
  const storage = await sessions.openReadOnly(sessionId, context);
  const session = createReadOnlySession(storage);
  try {
    const origin = await readStoredSessionOriginFromSession(session, sessionId, path);
    if (ownership) await assertSavedPlacement(session, sessionId, context, ownership);
    const selection = await readActiveSelection(session, storage);
    return { selection, origin };
  } finally {
    await session.close(context);
  }
}

export async function readSavedChildRuns(sessions: PoSessionStorageService, ownership: SqliteTranscriptOwnership) {
  const session = createReadOnlySession(await sessions.openReadOnly(ownership.sessionId, context));
  try {
    const identity = await session.snapshot(SessionIdentityDoc, context);
    if (identity?.id !== ownership.sessionId) throw new Error('Durable session identity mismatch');
    await assertSavedPlacement(session, ownership.sessionId, context, ownership);
    return await readChildRunSummaries(session, context);
  } finally {
    await session.close(context);
  }
}

async function readActiveSelection(
  session: Session,
  storage: Storage,
): Promise<ContextProjection['selection'] | undefined> {
  const conversationId = (await session.snapshot(DurableNavigationDoc, context))?.activeConversationId;
  if (conversationId === null || conversationId === undefined) return undefined;
  const projected = await findNewestDurableEntry(
    (query, limit, cursor, scanContext) =>
      storage.scanEntries({ conversationId, ...query }, limit, cursor, scanContext),
    context,
    (entry) =>
      entry.type === 'custom' &&
      entry.customType === PO_CONTEXT_ENTRY_TYPE &&
      readProjectedSelection(entry.data) !== undefined,
  );
  return projected?.type === 'custom' ? readProjectedSelection(projected.data) : undefined;
}
