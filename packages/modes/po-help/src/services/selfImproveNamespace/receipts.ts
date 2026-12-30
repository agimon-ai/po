import type { SelfImproveNamespaceOptions, SelfImproveOperation } from './type';

const MAX_OPERATIONS = 20;

/** Keep in-flight callbacks attached to the store that accepted the operation, even if Help itself unmounts. */
export function createOperationReceipts(options: SelfImproveNamespaceOptions) {
  const current = new Map<string, SelfImproveOperation>();
  const remember = (op: SelfImproveOperation) => {
    current.set(op.operationId, op);
    for (const [id, entry] of current) {
      if (current.size <= MAX_OPERATIONS) break;
      if (entry.state !== 'queued') current.delete(id);
    }
  };
  const store = () => options.operationStore?.();
  const start = async (operation: SelfImproveOperation) => {
    const db = store();
    if (db) await db.save(options.sessionId, operation);
    remember(operation);
    return async (result: SelfImproveOperation) => {
      remember(result);
      if (!db) return result;
      try {
        await db.save(options.sessionId, result);
        return result;
      } catch {
        // An operation may have committed. Never retry the effect because saving its receipt failed.
        const degraded = {
          ...result,
          receiptWarning: 'Could not save the outcome. Verify status and plugins before retrying.',
        };
        remember(degraded);
        return degraded;
      }
    };
  };
  return {
    start,
    async get(id: string) {
      return current.get(id) ?? (await store()?.get(options.sessionId, id));
    },
    async list() {
      const records = new Map(((await store()?.list(options.sessionId)) ?? []).map((op) => [op.operationId, op]));
      for (const [id, op] of current) records.set(id, op);
      return [...records.values()].sort((a, b) => (b.requestedAt ?? '').localeCompare(a.requestedAt ?? ''));
    },
  };
}
