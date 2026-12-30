import { createSession, MemoryStorage } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import { SessionIdentityDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { expect, it, vi } from 'vitest';

import { readSavedPromptReceipt } from '../../../../../src/server/savedPromptReceipt';
import { recordPromptReceipt } from '../../../../../src/services/durableQueue/promptReceipts';
import { boundDeliveryActorKey } from '../../../../../src/services/durableQueue/receiptIdentity';

const ownership = { sessionId: 'one', workspaceRoot: '/repo', workspaceId: 'workspace', groupingRoot: '/group' };
const actorKey = boundDeliveryActorKey(undefined, 'owner')!;

async function fixture() {
  const storage = new MemoryStorage();
  const close = vi.spyOn(storage, 'close').mockResolvedValue(undefined);
  const session = createSession(storage);
  await session.commit(async (tx) => {
    (await tx.doc(SessionIdentityDoc)).id = ownership.sessionId;
    const metadata = await tx.doc(SessionMetadataDoc);
    metadata.workspaceRoot = ownership.workspaceRoot;
    metadata.execution = JSON.stringify({
      cwd: '/repo',
      repoRoot: '/repo',
      workspaceId: 'workspace',
      groupingRoot: '/group',
    });
    await recordPromptReceipt(tx, { actorKey, clientRequestId: 'request' }, 'receipt');
  }, context);
  await session.close(context);
  close.mockClear();
  return { sessions: { openReadOnly: vi.fn(async () => storage) }, close, commit: vi.spyOn(storage, 'commit') };
}

it('reads only the bound actor and request without writing', async () => {
  const { sessions, close, commit } = await fixture();
  expect(await readSavedPromptReceipt(sessions, ownership, 'request', actorKey, context)).toEqual({
    status: 'admitted',
    intent: 'ordinary_prompt',
    clientRequestId: 'request',
    receiptId: 'receipt',
  });
  expect(sessions.openReadOnly).toHaveBeenCalledWith('one', context);
  expect(await readSavedPromptReceipt(sessions, ownership, 'other', actorKey, context)).toBeUndefined();
  const other = boundDeliveryActorKey(undefined, 'other')!;
  expect(await readSavedPromptReceipt(sessions, ownership, 'request', other, context)).toBeUndefined();
  expect(close).toHaveBeenCalledTimes(3);
  expect(commit).not.toHaveBeenCalled();
});

it.each(['sessionId', 'workspaceRoot', 'workspaceId', 'groupingRoot'])(
  'rejects mismatched %s and closes storage',
  async (key) => {
    const { sessions, close } = await fixture();
    const wrong = { ...ownership, [key]: '/other' };
    await expect(readSavedPromptReceipt(sessions, wrong, 'request', actorKey, context)).rejects.toThrow(
      /identity|workspace/,
    );
    expect(close).toHaveBeenCalledOnce();
  },
);
