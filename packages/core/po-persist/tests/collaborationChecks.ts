import { Effect } from 'effect';
import { expect } from 'vitest';

import type { CollaborationStores } from '../src/exports';
const run = Effect.runPromise;
export const access = { sessionId: 'room', actorId: 'author', accessEpoch: 0 };
export async function checkStores({
  participation,
  epochs,
  journal,
  staging,
  attachments,
  attention,
}: CollaborationStores) {
  expect(await run(participation.readInternal())).toEqual({ state: 'on', revision: 0, heldIds: [] });
  let checks = 0;
  const revoked = { ...access, current: () => ++checks === 1 };
  expect(await run(Effect.flip(participation.compareAndSet(revoked, 0, 'off')))).toMatchObject({
    code: 'access_revoked',
  });
  expect(checks).toBe(2);
  expect(await run(participation.readInternal())).toEqual({ state: 'on', revision: 0, heldIds: [] });
  const races = await Promise.allSettled(
    ['off', 'pending-off'].map((state) =>
      run(participation.compareAndSet(access, 0, state as 'off' | 'pending-off', ['a'])),
    ),
  );
  expect(races.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(await run(Effect.flip(participation.compareAndSet(access, 0, 'on')))).toMatchObject({ code: 'conflict' });
  await Promise.all(['b', 'c'].map((id) => run(participation.holdInternal([id, 'a']))));
  const held = await run(participation.read(access));
  expect(held.revision).toBe(3);
  expect(held.heldIds.slice().sort()).toEqual(['a', 'b', 'c']);
  expect(await run(participation.compareAndSet(access, 3, 'off', ['b']))).toEqual({
    state: 'off',
    revision: 4,
    heldIds: ['b'],
  });
  const bytes = new Uint8Array([0, 255, 2]);
  const upload = {
    destination: 'people_only',
    bytes,
    fileName: 'private',
    mediaType: 'application/octet-stream',
  } as const;
  const stage = await run(staging.stage(access, upload));
  const message = {
    expiresAt: Date.now() + 60000,
    body: 'private',
    clientRequestId: 'req',
    payloadDigest: 'digest',
    stagedIds: [stage.stagedId],
  };
  const cancelled = await run(staging.stage(access, upload));
  expect(await run(Effect.flip(staging.cancel({ ...access, actorId: 'other' }, cancelled.stagedId)))).toMatchObject({
    code: 'not_found',
  });
  await run(staging.cancel(access, cancelled.stagedId));
  expect(await run(Effect.flip(journal.append(access, { ...message, stagedIds: [cancelled.stagedId] })))).toMatchObject(
    { code: 'not_found' },
  );
  expect(await run(journal.page(access, { limit: 1 }))).toEqual([]);
  expect(await run(journal.receipt(access, message.clientRequestId))).toBeUndefined();
  expect(await run(Effect.flip(attachments.read(access, stage.stagedId)))).toMatchObject({ code: 'not_found' });
  expect(await run(Effect.flip(journal.append({ ...access, actorId: 'other' }, message)))).toMatchObject({
    code: 'not_found',
  });
  expect(
    await run(Effect.flip(journal.append(access, { ...message, stagedIds: [stage.stagedId, 'missing'] }))),
  ).toMatchObject({ code: 'not_found' });
  const event = await run(journal.append(access, message));
  expect(await run(journal.receipt(access, message.clientRequestId))).toEqual({
    eventId: event.eventId,
    expiresAt: message.expiresAt,
  });
  expect(await run(journal.receipt({ ...access, actorId: 'other' }, message.clientRequestId))).toBeUndefined();
  expect(event.sequence).toBe(1);
  const recipient = { ...access, actorId: 'recipient' };
  const target = {
    journal: 'people_only',
    eventId: event.eventId,
    recipientId: recipient.actorId,
    kind: 'mention',
  } as const;
  await run(attention.record(access, target));
  await run(attention.record(access, target));
  expect(await run(attention.author(recipient, target))).toBe(access.actorId);
  expect(await run(Effect.flip(attention.record(recipient, target)))).toMatchObject({ code: 'forbidden' });
  expect(await run(attention.list(access))).toEqual([]);
  const items = await run(attention.list(recipient));
  expect(items).toEqual([
    { messageId: event.eventId, kind: 'mention', mentionId: expect.any(String), createdAt: event.createdAt },
  ]);
  const ack = { mentionId: items[0]!.mentionId };
  expect(await run(Effect.flip(attention.ackMention(access, ack)))).toMatchObject({ code: 'not_found' });
  await run(attention.ackMention(recipient, ack));
  await run(attention.record(access, target));
  expect(await run(attention.list(recipient))).toEqual([]);
  const reply = { ...target, journal: 'assistant', eventId: 'receipt', kind: 'reply' } as const;
  await run(attention.record(access, { ...reply, recipientId: access.actorId }));
  expect(await run(attention.author(recipient, reply))).toBe(access.actorId);
  await run(attention.record(access, reply));
  for (const entry of [target, reply])
    expect(await run(attention.lookupMessageWindow(recipient, { ...entry, limit: 1 }))).toEqual({
      journal: entry.journal,
      eventIds: [entry.eventId],
    });
  await run(attention.updateReadWatermark(recipient, { journal: 'people_only', sequence: 1 }));
  expect(await run(attention.list(recipient))).toHaveLength(1);
  await run(attention.updateReadWatermark(recipient, { journal: 'assistant', sequence: 1 }));
  await run(attention.updateReadWatermark(recipient, { journal: 'assistant', sequence: 0 }));
  expect(await run(attention.list(recipient))).toEqual([]);
  expect(await run(attention.list(access))).toEqual([]);
  expect(await run(participation.readInternal())).toEqual({ state: 'off', revision: 4, heldIds: ['b'] });
  expect(await run(journal.append(access, message))).toEqual(event);
  expect(await run(Effect.flip(journal.append(access, { ...message, payloadDigest: 'different' })))).toMatchObject({
    code: 'conflict',
  });
  expect(await run(journal.get(access, event.eventId))).toEqual(event);
  expect(await run(journal.page(access, { limit: 1, beforeSequence: 1 }))).toEqual([]);
  const files = await run(attachments.list(access, event.eventId));
  expect(files).toHaveLength(1);
  expect(files[0]).not.toHaveProperty('content');
  expect(await run(attachments.read(access, event.attachmentIds[0]!))).toEqual({ ...files[0], bytes });
  const pending = await run(staging.stage(access, upload));
  expect(await run(staging.purgeExpired('room', pending.expiresAt))).toBe(1);
  expect(await run(epochs.advance('room', 'author'))).toBe(1);
  expect(await run(Effect.flip(attention.list(access)))).toMatchObject({ code: 'access_revoked' });
  expect(await run(Effect.flip(participation.compareAndSet(access, 4, 'on')))).toMatchObject({
    code: 'access_revoked',
  });
  expect(await run(Effect.flip(journal.receipt(access, message.clientRequestId)))).toMatchObject({
    code: 'access_revoked',
  });
  expect(await run(Effect.flip(journal.page(access, { limit: 1 })))).toMatchObject({ code: 'access_revoked' });
  expect(await run(Effect.flip(attachments.read(access, event.attachmentIds[0]!)))).toMatchObject({
    code: 'access_revoked',
  });
  expect(await run(Effect.flip(participation.read({ ...access, sessionId: 'other' })))).toMatchObject({
    code: 'forbidden',
  });
}
