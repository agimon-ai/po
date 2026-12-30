import type { Storage } from '@agimon-ai/po-agent';
import type { Context as IoContext } from '@agimon-ai/po-contract/context';
import { Context } from 'effect';

export const PO_SESSION_STORAGE_SERVICE = 'po/session-storage';

/** One agent session's storage, held by a single writer until released. */
export interface PoSessionStorage {
  readonly storage: Storage;
  /** Throws once another writer may own the session; checked before every write. */
  assertWritable(): void | Promise<void>;
  /** Closes `storage` and gives the session up, after its harness closed. */
  release(context: IoContext): Promise<void>;
}

export interface PoSessionStorageRequest {
  /** Omitted for a new session, which gets a fresh id. */
  readonly sessionId?: string;
  /** Recorded on a new session. */
  readonly parentSessionId?: string;
  /** Resume only: refuse to create a session that was never stored. */
  readonly existing?: boolean;
}

export interface PoStoredSession {
  readonly sessionId: string;
  /** Epoch milliseconds of the session's last write. */
  readonly updatedAt: number;
}

/**
 * Where agent sessions live, keyed by session id: one SQLite file per session on Node, the
 * Durable Object's own SQLite on the edge. Callers never see a file, a path or a database.
 */
export interface PoSessionStorageService {
  readonly abiVersion: 1;
  /** Existing journal only. Refuse if another writer owns it, including in this host. */
  openExclusiveExisting?(sessionId: string, context: IoContext): Promise<PoSessionStorage>;
  open(request: PoSessionStorageRequest, context: IoContext): Promise<PoSessionStorage>;
  /** A stored session without taking ownership or migrating it. The caller closes the storage. */
  openReadOnly(sessionId: string, context: IoContext): Promise<Storage>;
  list(context: IoContext): Promise<readonly PoStoredSession[]>;
  /**
   * Deletes a stored session behind its ownership lease. `'busy'` while a live owner holds it;
   * an already missing session is `'removed'`. Hosts without teardown leave it out.
   */
  remove?(sessionId: string, context: IoContext): Promise<'removed' | 'busy'>;
}

/** The `po/session-storage` key; its string identity matches po-core's host service key, so either resolves one binding. */
export class SessionStorage extends Context.Service<SessionStorage, PoSessionStorageService>()(
  PO_SESSION_STORAGE_SERVICE,
) {}
