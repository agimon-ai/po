import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { describe, expect, it } from 'vitest';

import { createSession, ROOT_CONVERSATION_ID } from '../src/exports';
import { MemoryStorage } from '../src/services/memoryStorage';
import { registerStorageConformance } from '../src/services/testing';

it('publishes prompt receipt writes to cached session transactions', async () => {
  const session = createSession(new MemoryStorage());
  const value = {
    orgId: 'org',
    actorId: 'person',
    opId: 'operation',
    conversationId: ROOT_CONVERSATION_ID,
    requestDigest: 'digest',
    kind: 'input',
    submissionId: null,
    heldId: null,
    state: 'completed',
    outcomeJson: null,
    createdAtMs: 1,
    updatedAtMs: 2,
    expiresAtMs: 100,
  };
  await session.commit((tx) => tx.upsertPromptReceipt(value), BACKGROUND_CONTEXT);
  expect(await session.commit((tx) => tx.promptReceipt(value), BACKGROUND_CONTEXT)).toEqual(value);
  await session.close(BACKGROUND_CONTEXT);
});
registerStorageConformance({ describe, expect, it }, 'MemoryStorage', async (use) => {
  const storage = new MemoryStorage();
  try {
    await use(storage);
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
});
