import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { usePoDb, type ModelQuery, type ScopedPoDbNamespace, type ScopedPoDbTransaction } from '@agimon-ai/po-db';
import { eq, or } from 'drizzle-orm';

import type { NetworkModel } from './model';

export function networkDrizzle(tx: ScopedPoDbTransaction): ModelQuery<NetworkModel> {
  return tx.query<NetworkModel>('network');
}
export async function removeNetworkSession(id: string, tx: ScopedPoDbTransaction) {
  const {
    db,
    tables: { inbox, outbox, reports },
  } = networkDrizzle(tx);
  await db.delete(inbox).where(eq(inbox.session_key, id));
  await db.delete(outbox).where(eq(outbox.session_key, id));
  await db.delete(reports).where(or(eq(reports.parent_session_id, id), eq(reports.child_session_id, id)));
}
export async function openNetworkDatabase(scope: PoServerScopeService, host: boolean) {
  let close: () => void = () => {};
  try {
    const connection = await new Promise<ScopedPoDbNamespace>((resolve, reject) => {
      close = usePoDb(scope, {
        onBind: resolve,
        onUnavailable(message, cause) {
          reject(new Error(message, { cause }));
        },
        ...(host ? { onSessionRemoved: removeNetworkSession } : {}),
      });
    });
    return { connection, close };
  } catch (error) {
    close();
    throw error;
  }
}
