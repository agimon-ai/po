import type { Session } from '@agimon-ai/po-agent';
import type { Context } from '@agimon-ai/po-contract/context';

import { SessionIdentityDoc } from './docs';

/** The directory every durable session journal lives in, under the sessions root. */
export const DURABLE_DIRECTORY = 'durable-v1';
/** Stamps a new session's identity, or checks an existing one matches the requested id. */
export async function initializeSessionIdentity(
  session: Session,
  request: { readonly id: string; readonly existing: boolean; readonly parentSessionId?: string },
  context: Context,
): Promise<void> {
  const identity = await session.snapshot(SessionIdentityDoc, context);
  if (request.existing && (!identity || identity.id !== request.id))
    throw new Error('SQLite session id does not match the requested session');
  if (request.existing) return;
  await session.commit(async (tx) => {
    const doc = await tx.doc(SessionIdentityDoc);
    doc.id = request.id;
    doc.createdAt = Date.now();
    doc.parentSessionId = request.parentSessionId ?? '';
  }, context);
}
