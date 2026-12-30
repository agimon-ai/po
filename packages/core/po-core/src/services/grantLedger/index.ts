import type { GrantKey, GrantLedger, GrantLedgerOptions } from './type';

export type { GrantKey, GrantLedger, GrantLedgerOptions } from './type';

export const GRANT_TTL_MS = 15 * 60 * 1000;
export const GRANT_MAX_PER_SESSION = 64;

const entryKey = (key: GrantKey): string => JSON.stringify([key.owner, key.operationName, key.pin]);

/**
 * In-memory single-use grant ledger, partitioned by session so one session never spends another's grant.
 * ponytail: grants live only in this process, so a restart forgets unspent grants and the person is asked again.
 * Persisting them through the po-approval store is out of scope until a restart-safe retry is needed.
 */
export function createGrantLedger(options: GrantLedgerOptions = {}): GrantLedger {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? GRANT_TTL_MS;
  const cap = options.maxPerSession ?? GRANT_MAX_PER_SESSION;
  /** sessionId -> entry key -> expiry, in mint order so the first entry is the oldest. */
  const sessions = new Map<string, Map<string, number>>();

  return {
    mint(key) {
      const at = now();
      let grants = sessions.get(key.sessionId);
      if (grants === undefined) {
        grants = new Map();
        sessions.set(key.sessionId, grants);
      }
      for (const [entry, expires] of grants) if (expires <= at) grants.delete(entry);
      const entry = entryKey(key);
      // Re-minting moves the grant to the newest position with a fresh expiry.
      grants.delete(entry);
      while (grants.size >= cap) {
        const oldest = grants.keys().next();
        if (oldest.done) break;
        grants.delete(oldest.value);
      }
      grants.set(entry, at + ttl);
    },
    consume(key) {
      const grants = sessions.get(key.sessionId);
      if (grants === undefined) return false;
      const entry = entryKey(key);
      const expires = grants.get(entry);
      if (expires === undefined) return false;
      grants.delete(entry);
      if (grants.size === 0) sessions.delete(key.sessionId);
      return expires > now();
    },
    async checkAll(keys) {
      const at = now();
      return keys.map((key) => {
        const grants = sessions.get(key.sessionId);
        if (grants === undefined) return false;
        const expires = grants.get(entryKey(key));
        return expires !== undefined && expires > at;
      });
    },
    async commitAll(keys) {
      if (keys.length === 0) return true;
      const at = now();
      const unique = new Map<string, GrantKey>();
      for (const key of keys) unique.set(`${key.sessionId}\0${entryKey(key)}`, key);
      for (const key of unique.values()) {
        const grants = sessions.get(key.sessionId);
        const expires = grants?.get(entryKey(key));
        if (expires === undefined || expires <= at) return false;
      }
      for (const key of unique.values()) {
        const grants = sessions.get(key.sessionId)!;
        grants.delete(entryKey(key));
        if (grants.size === 0) sessions.delete(key.sessionId);
      }
      return true;
    },
    clear(sessionId) {
      sessions.delete(sessionId);
    },
  };
}
