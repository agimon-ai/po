import type { IntelligenceCursorKey, IntelligenceCursorStore } from './types';

interface StoredCursor {
  readonly key: IntelligenceCursorKey;
  readonly cursor: string;
}

export function serializeCursorKey(key: IntelligenceCursorKey): string {
  return JSON.stringify([
    key.contributorId,
    key.schemaVersion,
    key.sessionGeneration,
    key.partitionKey,
    key.authorityFingerprint,
  ]);
}

/**
 * In-memory partitioned cursor store supporting immediate invalidation on
 * contributor disposal, generation reload, and authority partition changes.
 */
export function createCursorStore(): IntelligenceCursorStore {
  const entries = new Map<string, StoredCursor>();

  return {
    get(key) {
      return entries.get(serializeCursorKey(key))?.cursor;
    },
    set(key, cursor) {
      entries.set(serializeCursorKey(key), { key: { ...key }, cursor });
    },
    delete(key) {
      entries.delete(serializeCursorKey(key));
    },
    clearContributor(contributorId, sessionGeneration) {
      for (const [id, entry] of entries) {
        if (
          entry.key.contributorId === contributorId &&
          (sessionGeneration === undefined || entry.key.sessionGeneration === sessionGeneration)
        ) {
          entries.delete(id);
        }
      }
    },
    clearGeneration(sessionGeneration) {
      for (const [id, entry] of entries) {
        if (entry.key.sessionGeneration === sessionGeneration) {
          entries.delete(id);
        }
      }
    },
    clearPartition(partitionKey) {
      for (const [id, entry] of entries) {
        if (entry.key.partitionKey === partitionKey) {
          entries.delete(id);
        }
      }
    },
    clearAll() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
