import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ConversationId, Tx } from '@agimon-ai/po-agent';
import { createHistoryOwnership } from '@agimon-ai/po-host-node';
import {
  DURABLE_BACKGROUND_CONTEXT as context,
  openSqliteSessionStorage,
  sqliteSessionFile,
} from '@agimon-ai/po-host-node';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { DurableNavigationDoc, IdentityHistoryDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { SqliteStorage } from '@agimon-ai/po-persist/sqlite';
import { expect, it, vi } from 'vitest';

import {
  readActivityRunSqlite,
  readGroupedSqliteTranscript,
  readSqliteTranscript,
  readTranscriptItemsSqlite,
} from '../src/exports/history';

async function stored(root: string, sessionId: string, write: (tx: Tx) => Promise<void>) {
  const opened = await openSqliteSessionStorage(
    { sessionsRoot: root, sessionId, historyOwnership: createHistoryOwnership() },
    context,
  );
  await opened.session.commit(write, context);
  await opened.session.close(context);
  await opened.historyLease.release();
}

/** Writes the identity entry and its history doc in one commit, as `appendCustomEntry` does. */
async function identity(tx: Tx, conversationId: ConversationId) {
  const data = { name: 'profile' };
  const entry = await tx.appendEntry(conversationId, { kind: 'po-profile-identity', data });
  (await tx.doc(IdentityHistoryDoc, conversationId)).items.push({ seq: Number(entry.id), data });
}

it('reads a completed durable transcript with stable string identities and workspace authorization', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-transcript-'));
  try {
    await stored(root, 'saved', async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      (await tx.doc(DurableNavigationDoc)).activeConversationId = conversation.id;
      const metadata = await tx.doc(SessionMetadataDoc);
      metadata.workspaceRoot = '/repo';
      metadata.execution = JSON.stringify({
        cwd: '/repo',
        repoRoot: '/repo',
        groupingRoot: '/repo',
        workspaceId: 'workspace',
      });
      await identity(tx, conversation.id);
      for (let index = 0; index < 5; index++)
        await tx.appendEntry(conversation.id, {
          kind: 'pi.user',
          model: [{ role: 'user', content: `message ${index}`, timestamp: 100 + index }],
        });
    });
    const sessions = createNodePlatform({ sessionsRoot: root }).sessions;
    const before = await fs.readFile(sqliteSessionFile(root, 'saved'));
    const ownership = { sessionId: 'saved', workspaceRoot: '/repo', workspaceId: 'workspace', groupingRoot: '/repo' };
    const page = await readSqliteTranscript(sessions, 'saved', { limit: 2 }, context, ownership);
    expect(page.entries).toHaveLength(2);
    expect(page.entries[0]).toMatchObject({ type: 'message', message: { content: 'message 3' }, timestamp: 103 });
    expect(page.context).toEqual([expect.objectContaining({ customType: 'po-profile-identity' })]);
    const older = await readSqliteTranscript(
      sessions,
      'saved',
      { limit: 2, cursor: page.olderCursor! },
      context,
      ownership,
    );
    expect(older.entries[0]).toMatchObject({ message: { content: 'message 1' } });
    expect(await fs.readFile(sqliteSessionFile(root, 'saved'))).toEqual(before);
    await expect(
      readSqliteTranscript(sessions, 'saved', {}, context, { ...ownership, workspaceId: 'foreign' }),
    ).rejects.toThrow('workspace');
    await expect(
      readSqliteTranscript(sessions, 'saved', {}, context, { ...ownership, sessionId: 'foreign' }),
    ).rejects.toThrow('session');
    await expect(readSqliteTranscript(sessions, 'missing', {}, context)).rejects.toThrow();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reads a page of a long completed transcript without loading the whole conversation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-transcript-long-'));
  try {
    await stored(root, 'long', async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      (await tx.doc(DurableNavigationDoc)).activeConversationId = conversation.id;
      for (let index = 0; index < 1000; index++)
        await tx.appendEntry(conversation.id, {
          kind: 'pi.user',
          model: [{ role: 'user', content: `message ${index}`, timestamp: index }],
        });
      await identity(tx, conversation.id);
      for (let index = 1000; index < 1050; index++)
        await tx.appendEntry(conversation.id, {
          kind: 'pi.user',
          model: [{ role: 'user', content: `message ${index}`, timestamp: index }],
        });
    });
    const scan = vi.spyOn(SqliteStorage.prototype, 'scanEntries');
    const page = await readSqliteTranscript(
      createNodePlatform({ sessionsRoot: root }).sessions,
      'long',
      { limit: 50 },
      context,
    );
    expect(page.entries.map((entry) => (entry as { message: { content: string } }).message.content)).toEqual(
      Array.from({ length: 50 }, (_, index) => `message ${1000 + index}`),
    );
    expect(page.context).toEqual([expect.objectContaining({ customType: 'po-profile-identity' })]);
    // The page plus one look-ahead; the identity comes from its doc, not a scan back through 1000 entries.
    expect(scan.mock.calls.map(([, limit]) => limit)).toEqual([51]);
    scan.mockRestore();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reads grouped pages across a forked SQLite conversation with bounded scans and flat-read symmetry', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-transcript-grouped-fork-'));
  try {
    let parentId!: ConversationId;
    let forkPointId!: import('@agimon-ai/po-agent').EntryId;
    let childResultId!: import('@agimon-ai/po-agent').EntryId;
    await stored(root, 'forked', async (tx) => {
      const parent = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      parentId = parent.id;
      await tx.appendEntry(parent.id, {
        kind: 'pi.user',
        model: [{ role: 'user', content: 'root prompt', timestamp: 1 }],
      });
      const forkPoint = await tx.appendEntry(parent.id, {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'p1', name: 'read', arguments: {} }],
            timestamp: 2,
          } as never,
        ],
      });
      forkPointId = forkPoint.id;
      await tx.appendEntry(parent.id, {
        kind: 'pi.user',
        model: [{ role: 'user', content: 'abandoned branch', timestamp: 3 }],
      });
    });
    await stored(root, 'forked', async (tx) => {
      const child = await tx.forkConversation(parentId, forkPointId, {
        ownership: { kind: 'ownerless' },
      });
      const childResult = await tx.appendEntry(child.id, {
        kind: 'pi.toolResult',
        model: [
          {
            role: 'toolResult',
            toolCallId: 'p1',
            toolName: 'read',
            content: [{ type: 'text', text: 'child result' }],
            isError: false,
            timestamp: 4,
          } as never,
        ],
      });
      childResultId = childResult.id;
      await tx.appendEntry(child.id, {
        kind: 'pi.assistant',
        model: [{ role: 'assistant', content: [{ type: 'text', text: 'child done' }], timestamp: 5 } as never],
      });
      (await tx.doc(DurableNavigationDoc)).activeConversationId = child.id;
    });
    const sessions = createNodePlatform({ sessionsRoot: root }).sessions;
    const scan = vi.spyOn(SqliteStorage.prototype, 'scanEntries');
    const grouped = await readGroupedSqliteTranscript(sessions, 'forked', { limit: 10 }, context);
    expect(scan.mock.calls.map(([, limit]) => limit)).toEqual([11]);
    scan.mockRestore();

    const flat = await readSqliteTranscript(sessions, 'forked', { limit: 10 }, context);
    const groupedIds = grouped.items.flatMap((item) =>
      item.kind === 'entry'
        ? [(item.entry as { id: string }).id]
        : item.records.map((record) => (record as { id: string }).id),
    );
    expect(groupedIds).toEqual(flat.entries.map((entry) => (entry as { id: string }).id));
    expect(grouped.items.map((item) => item.kind)).toEqual(['entry', 'activity', 'entry']);
    const activity = grouped.items[1]!;
    if (activity.kind === 'activity') {
      expect(activity.calls).toEqual([
        { toolCallId: 'p1', callEntryId: String(forkPointId), resultEntryId: String(childResultId) },
      ]);
    }

    // Dormant items-v1: the same records as turn-aligned items, scanned in one bounded batch.
    const itemScan = vi.spyOn(SqliteStorage.prototype, 'scanEntries');
    const items = await readTranscriptItemsSqlite(sessions, 'forked', {}, context);
    itemScan.mockRestore();
    expect(items).toMatchObject({ turnAligned: true, revision: 0, olderCursor: null });
    expect(items.items).toEqual(
      grouped.items.map((item) =>
        item.kind === 'entry'
          ? item
          : {
              kind: 'activity',
              id: item.id,
              records: item.records,
              calls: [{ ...item.calls[0], ordinal: 0 }],
              ordinalBase: 'start',
              totals: { calls: 1, failed: 0, names: ['read'], complete: true },
            },
      ),
    );
    await expect(
      readTranscriptItemsSqlite(sessions, 'forked', {}, context, {
        sessionId: 'other',
        workspaceRoot: root,
      }),
    ).rejects.toThrow('Saved transcript does not belong to this session');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('pages the omitted middle of a cut saved activity run and rejects a wrong-kind cursor', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-transcript-run-'));
  try {
    await stored(root, 'cut', async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      (await tx.doc(DurableNavigationDoc)).activeConversationId = conversation.id;
      await tx.appendEntry(conversation.id, {
        kind: 'pi.user',
        model: [{ role: 'user', content: 'Verify the build', timestamp: 1 }],
      });
      for (let call = 0; call < 12; call++) {
        await tx.appendEntry(conversation.id, {
          kind: 'pi.assistant',
          model: [
            {
              role: 'assistant',
              content: [{ type: 'toolCall', id: 't' + call, name: 'read', arguments: {} }],
              timestamp: 2 + call * 2,
            } as never,
          ],
        });
        await tx.appendEntry(conversation.id, {
          kind: 'pi.toolResult',
          model: [
            {
              role: 'toolResult',
              toolCallId: 't' + call,
              toolName: 'read',
              content: [{ type: 'text', text: 'x'.repeat(400_000) }],
              isError: false,
              timestamp: 3 + call * 2,
            } as never,
          ],
        });
      }
    });
    const sessions = createNodePlatform({ sessionsRoot: root }).sessions;
    const page = await readTranscriptItemsSqlite(sessions, 'cut', { items: 1 }, context);
    const run = page.items.find((item) => item.kind === 'activity');
    if (!run || run.kind !== 'activity' || !run.gap) throw new Error('expected a cut activity run');
    const headLast = Math.max(...(run.head ?? []).map((record) => Number((record as { id: string }).id)));
    const tailFirst = Number((run.records[0] as { id: string }).id);
    const middle: string[] = [];
    let cursor: string | null = run.gap.groupCursor;
    while (cursor) {
      const part = await readActivityRunSqlite(sessions, 'cut', { groupCursor: cursor, limit: 3 }, context);
      middle.unshift(...part.records.map((record) => (record as { id: string }).id));
      cursor = part.olderCursor;
    }
    expect(middle).toEqual(
      Array.from({ length: tailFirst - headLast - 1 }, (_, index) => String(headLast + 1 + index)),
    );
    await expect(readActivityRunSqlite(sessions, 'cut', { groupCursor: 'stale' }, context)).rejects.toThrow();
    if (page.olderCursor)
      await expect(readActivityRunSqlite(sessions, 'cut', { groupCursor: page.olderCursor }, context)).rejects.toThrow(
        'Invalid activity run cursor',
      );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
