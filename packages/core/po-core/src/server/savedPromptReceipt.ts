import { createReadOnlySession } from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';
import { SessionIdentityDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { readSavedExecution } from '@agimon-ai/po-persist/history';

import type { PoSessionStorageService } from '../schemas/platform';
import { PromptReceiptsDoc } from '../services/durableQueue/docs';
import { lookupPromptReceipt, type OrdinaryReceipt } from '../services/durableQueue/promptReceipts';

/** Reconcile a bound actor's admission without starting a session host. */
export async function readSavedPromptReceipt(
  sessions: Pick<PoSessionStorageService, 'openReadOnly'>,
  ownership: { sessionId: string; workspaceRoot: string; workspaceId?: string; groupingRoot?: string },
  clientRequestId: string,
  actorKey: string,
  context: Context,
): Promise<OrdinaryReceipt | undefined> {
  const session = createReadOnlySession(await sessions.openReadOnly(ownership.sessionId, context));
  try {
    const identity = await session.snapshot(SessionIdentityDoc, context);
    if (identity?.id !== ownership.sessionId) throw new Error('Durable session identity mismatch');
    const metadata = await session.snapshot(SessionMetadataDoc, context);
    const execution = readSavedExecution(metadata?.execution, ownership.workspaceRoot);
    if (
      metadata?.workspaceRoot !== ownership.workspaceRoot ||
      !execution ||
      (ownership.workspaceId !== undefined && execution.workspaceId !== ownership.workspaceId) ||
      (ownership.groupingRoot !== undefined && execution.groupingRoot !== ownership.groupingRoot)
    )
      throw new Error('Saved session does not belong to this workspace');
    const doc = await session.snapshot(PromptReceiptsDoc, context);
    return lookupPromptReceipt(doc?.receipts ?? [], { clientRequestId, actorKey }, Date.now());
  } finally {
    await session.close(context);
  }
}
