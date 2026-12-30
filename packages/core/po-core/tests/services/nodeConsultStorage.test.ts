import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import { createHistoryOwnership, openSqliteSessionStorage } from '@agimon-ai/po-host-node';
import { expect, it } from 'vitest';

import { createNodeConsultStorage } from '../../src/server/nodeConsultStorage';

it('commits only a completed answer with its receipt across SQLite restart', async () => {
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-consult-'));
  const open = (existing: boolean) =>
    openSqliteSessionStorage(
      { sessionsRoot, sessionId: 'room', existing, historyOwnership: createHistoryOwnership() },
      context,
    );
  const first = await open(false);
  const conversationId = await first.session.commit(
    async (tx) => (await tx.createConversation({ ownership: { kind: 'ownerless' } })).id,
    context,
  );
  let revoked = false;
  const bind = (owner: typeof first) =>
    createNodeConsultStorage((id) =>
      id === 'room'
        ? {
            session: owner.session,
            conversationId,
            assertWritable: () => {
              if (revoked) throw Error('lease lost');
              return owner.historyLease.assertQuiescent();
            },
          }
        : undefined,
    );
  const receipt = {
    operationId: 'op',
    actorId: 'actor',
    clientRequestId: 'request',
    payloadDigest: 'hash',
    expiresAt: Date.now() + 60000,
    targetProfileId: 'review',
    targetProfileVersion: '1',
  };
  const text = '[Consult: Review · 1] done';
  try {
    const store = bind(first);
    await store.transaction('room', (tx) => tx.put({ ...receipt, status: 'running' }));
    const publish = (fail: boolean) =>
      store.transaction('room', (tx) => {
        if (tx.receipt('op')?.status !== 'running') throw Error('conflict');
        tx.put({ ...receipt, status: 'completed' });
        tx.append({ lane: 'assistant', id: 'op', text });
        if (fail) throw Error('revoked');
      });
    await expect(publish(true)).rejects.toThrow('revoked');
    expect(await store.read('room', 'op')).toMatchObject({ status: 'running' });
    await expect(
      store.transaction('room', (tx) => {
        tx.put({ ...receipt, status: 'completed' });
        tx.append({ lane: 'assistant', id: 'op', text });
        revoked = true;
      }),
    ).rejects.toThrow('lease lost');
    revoked = false;
    expect(await store.read('room', 'op')).toMatchObject({ status: 'running' });
    await publish(false);
    await expect(publish(false)).rejects.toThrow('conflict');
  } finally {
    await first.session.close(context);
    await first.historyLease.release();
  }
  const second = await open(true);
  try {
    const store = bind(second);
    expect(await store.read('room', 'op')).toEqual({ ...receipt, status: 'completed' });
    const { items } = await second.storage.scanEntries({ conversationId }, 10, undefined, context);
    expect(items).toHaveLength(1);
    const id = String(items[0]!.id);
    expect(await store.assistantTurns('room', [id])).toEqual([{ lane: 'assistant', id, text }]);
    const user = await second.session.commit(
      (tx) =>
        tx.appendEntry(conversationId, {
          kind: 'pi.user',
          model: [{ role: 'user', content: 'not an assistant turn', timestamp: 1 }],
        }),
      context,
    );
    await expect(store.assistantTurns('room', [String(user.id)])).rejects.toThrow();
    await expect(store.assistantTurns('room', ['people_only'])).rejects.toThrow();
    await expect(store.read('other', 'op')).rejects.toThrow();
  } finally {
    await second.session.close(context);
    await second.historyLease.release();
    await fs.rm(sessionsRoot, { recursive: true, force: true });
  }
});
