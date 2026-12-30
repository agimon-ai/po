// The org vault in `PoNetworkObject` SQL: po-vault's names, limits and revisions, sealed under `PO_VAULT_KEY`.
import {
  assertEntryName,
  assertRevision,
  serializeValue,
  VaultError,
  VAULT_ACCOUNT_VERSION,
  type VaultAccountAnswer,
  type VaultAccountOperation,
  type VaultAccountRequest,
  type VaultDeleteOptions,
  type VaultErrorCode,
  type VaultPutOptions,
  type VaultEntrySummary,
  type VaultRecord,
  type VaultValue,
} from '@agimon-ai/po-vault';

import { openSecret, sealSecret } from './sealedCredentialStore';

/** Durable Object RPC drops custom error fields, so every vault call answers with a code instead of throwing. */
export type VaultStoreResult<T> = ({ readonly ok: true } & T) | { readonly ok: false; readonly code: VaultErrorCode };

export interface VaultStoreContext {
  readonly sql: SqlStorage;
  readonly caller?: string;
  /** Authorization can change while sealing. Check before the synchronous org and lease fences. */
  readonly canCommit?: () => Promise<boolean>;
  /** `PO_VAULT_KEY`. Missing or short makes every call `unavailable`. */
  readonly secret: string | undefined;
  /** The org the object belongs to. Part of every AAD, so a row copied to another org never opens. */
  readonly org: string;
  /**
   * One member's private vault: their `spacePersonKey`. Their rows live apart from the org's and seal under an AAD
   * naming them, so a row copied to another member, or into the org's table, never opens. Absent for the org's own.
   */
  readonly member?: string;
  /** Runs after every `await`; throws when the org was purged meanwhile, so no write lands after a purge. */
  readonly assertActive: () => void;
}

// Type aliases, not interfaces: `SqlStorage.exec` needs an index-signature-compatible row type.
type Row = { revision: number; updated_at: number; wrapped: string; sealed: string };

type WrittenRow = { revision: number; updated_at: number };

/** The org's table, or the members' table where every statement also names the member. Otherwise the same SQL. */
function scope(context: VaultStoreContext) {
  return context.member === undefined
    ? { table: 'vault_entries', where: '', column: '', value: '', owner: [] as string[] }
    : {
        table: 'member_vault_entries',
        where: 'member = ? AND ',
        column: 'member, ',
        value: '?, ',
        owner: [context.member],
      };
}

// The three revision statements of po-vault's sqlite vault, over sealed columns.
const putLastWriteWins = ({ table, column, value }: ReturnType<typeof scope>) =>
  `INSERT INTO ${table} (${column}namespace, key, revision, updated_at, wrapped, sealed)
  VALUES (${value}?, ?, ?, ?, ?, ?)
  ON CONFLICT (${column}namespace, key) DO UPDATE SET revision = ${table}.revision + 1, updated_at = excluded.updated_at,
    wrapped = excluded.wrapped, sealed = excluded.sealed
  RETURNING revision, updated_at`;
const putCreateOnly = ({ table, column, value }: ReturnType<typeof scope>) =>
  `INSERT INTO ${table} (${column}namespace, key, revision, updated_at, wrapped, sealed)
  VALUES (${value}?, ?, ?, ?, ?, ?)
  ON CONFLICT (${column}namespace, key) DO NOTHING
  RETURNING revision, updated_at`;
const putExpectRevision = ({ table, where }: ReturnType<typeof scope>) =>
  `UPDATE ${table} SET revision = ?, updated_at = ?, wrapped = ?, sealed = ?
  WHERE ${where}namespace = ? AND key = ? AND revision = ?
  RETURNING revision, updated_at`;

/** Creates the vault tables; the object's constructor calls it next to its other tables. */
export function createVaultTable(sql: SqlStorage): void {
  sql.exec('CREATE TABLE IF NOT EXISTS vault_deleted (address TEXT PRIMARY KEY, revision INTEGER NOT NULL)');
  sql.exec(
    'CREATE TABLE IF NOT EXISTS vault_leases (address TEXT PRIMARY KEY, caller TEXT NOT NULL, holder TEXT NOT NULL, fence TEXT NOT NULL, expires INTEGER NOT NULL, pending INTEGER)',
  );
  sql.exec(
    'CREATE TABLE IF NOT EXISTS vault_entries (namespace TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, wrapped TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY (namespace, key))',
  );
  sql.exec(
    'CREATE TABLE IF NOT EXISTS member_vault_entries (member TEXT NOT NULL, namespace TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, wrapped TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY (member, namespace, key))',
  );
}

/** Drops every vault entry, the org's and its members', for an org purge. */
export function purgeVault(sql: SqlStorage): void {
  createVaultTable(sql);
  sql.exec('DELETE FROM vault_deleted');
  sql.exec('DELETE FROM vault_leases');
  sql.exec('DELETE FROM vault_entries');
  sql.exec('DELETE FROM member_vault_entries');
}

/** Same floor as `sealSecret`, checked up front so every call without the key answers alike, data or not. */
function assertKey(context: VaultStoreContext): void {
  if (!context.secret || context.secret.length < 32) throw new VaultError({ code: 'unavailable' });
}

function entryAad(context: VaultStoreContext, namespace: string, key: string): string {
  const owner = context.member === undefined ? '' : `member:${context.member}:`;
  return `po-vault:${context.org}:${owner}${namespace}\0${key}`;
}

/** Vault errors keep their code; anything else (no key, a failed open, sqlite) is `unavailable`, its message dropped. */
async function answer<T>(work: () => Promise<T>): Promise<VaultStoreResult<T>> {
  try {
    return { ok: true, ...(await work()) };
  } catch (error) {
    return { ok: false, code: error instanceof VaultError ? error.code : 'unavailable' };
  }
}

/** Reads one entry. A row that won't open is `corrupt` and stays in place: a wrong key must never erase data. */
export function vaultGet(
  context: VaultStoreContext,
  namespace: string,
  key: string,
): Promise<VaultStoreResult<{ readonly record: VaultRecord | undefined }>> {
  return answer(async () => {
    assertEntryName(namespace, key);
    assertKey(context);
    const { table, where, owner } = scope(context);
    const row = context.sql
      .exec<Row>(
        `SELECT revision, updated_at, wrapped, sealed FROM ${table} WHERE ${where}namespace = ? AND key = ?`,
        ...owner,
        namespace,
        key,
      )
      .toArray()[0];
    if (row === undefined) return { record: undefined };
    let value: VaultValue;
    try {
      value = JSON.parse(await openSecret(context.secret, row, entryAad(context, namespace, key))) as VaultValue;
      serializeValue(value);
      assertRevision(row.revision);
    } catch {
      throw new VaultError({ code: 'corrupt' });
    }
    context.assertActive();
    return { record: { value, revision: row.revision, updatedAt: row.updated_at } };
  });
}

/** Every entry's name and history, sorted; reads no sealed column, but still needs the key, like every other call. */
export function vaultList(
  context: VaultStoreContext,
): Promise<VaultStoreResult<{ readonly entries: VaultEntrySummary[] }>> {
  return answer(async () => {
    assertKey(context);
    const { table, where, owner } = scope(context);
    const entries = context.sql
      .exec<{ namespace: string; key: string; revision: number; updated_at: number }>(
        `SELECT namespace, key, revision, updated_at FROM ${table} WHERE ${where}1 = 1 ORDER BY namespace, key`,
        ...owner,
      )
      .toArray()
      .map((row) => ({ namespace: row.namespace, key: row.key, revision: row.revision, updatedAt: row.updated_at }));
    return { entries };
  });
}
/** Seals first, then writes in one statement, so an interleaved call can't slip between the check and the write. */
export function vaultPut(
  context: VaultStoreContext,
  namespace: string,
  key: string,
  value: VaultValue,
  options?: VaultPutOptions,
  authorization?: VaultAccountRequest,
): Promise<VaultStoreResult<{ readonly record: VaultRecord }>> {
  return answer(async () => {
    assertEntryName(namespace, key);
    const expectRevision = options?.expectRevision;
    if (expectRevision !== undefined && expectRevision !== null) assertRevision(expectRevision);
    const text = serializeValue(value);
    assertKey(context);
    const { wrapped, sealed } = await sealSecret(context.secret, text, entryAad(context, namespace, key));
    if (context.canCommit && !(await context.canCommit())) throw new VaultError({ code: 'denied' });
    const clear = authorizeWrite(context, namespace, key, authorization);
    const at = Date.now();
    const rows = scope(context);
    // A removed credential must not regain its old revision after a fresh login.
    const previous = context.sql
      .exec<{ revision: number }>(
        'SELECT revision FROM vault_deleted WHERE address=?',
        addressOf(context, namespace, key),
      )
      .toArray()[0];
    const initial = (previous?.revision ?? 0) + 1;
    const written =
      expectRevision === undefined
        ? context.sql.exec<WrittenRow>(
            putLastWriteWins(rows),
            ...rows.owner,
            namespace,
            key,
            initial,
            at,
            wrapped,
            sealed,
          )
        : expectRevision === null
          ? context.sql.exec<WrittenRow>(
              putCreateOnly(rows),
              ...rows.owner,
              namespace,
              key,
              initial,
              at,
              wrapped,
              sealed,
            )
          : context.sql.exec<WrittenRow>(
              putExpectRevision(rows),
              expectRevision + 1,
              at,
              wrapped,
              sealed,
              ...rows.owner,
              namespace,
              key,
              expectRevision,
            );
    const row = written.toArray()[0];
    if (row === undefined) throw new VaultError({ code: 'conflict' });
    clear();
    return { record: { value: JSON.parse(text) as VaultValue, revision: row.revision, updatedAt: row.updated_at } };
  });
}

/** Deletes one entry; with `expectRevision`, only that revision, else `conflict`. */
export function vaultDelete(
  context: VaultStoreContext,
  namespace: string,
  key: string,
  options?: VaultDeleteOptions,
  authorization?: VaultAccountRequest,
): Promise<VaultStoreResult<object>> {
  return answer(async () => {
    assertEntryName(namespace, key);
    const expectRevision = options?.expectRevision;
    if (expectRevision !== undefined) assertRevision(expectRevision);
    assertKey(context);
    if (context.canCommit && !(await context.canCommit())) throw new VaultError({ code: 'denied' });
    const clear = authorizeWrite(context, namespace, key, authorization);
    const { table, where, owner } = scope(context);
    const match = expectRevision === undefined ? '' : ' AND revision = ?';
    const deleted = context.sql
      .exec<{ revision: number }>(
        'DELETE FROM ' + table + ' WHERE ' + where + 'namespace = ? AND key = ?' + match + ' RETURNING revision',
        ...owner,
        namespace,
        key,
        ...(expectRevision === undefined ? [] : [expectRevision]),
      )
      .toArray()[0];
    if (!deleted && expectRevision !== undefined) throw new VaultError({ code: 'conflict' });
    if (deleted)
      context.sql.exec(
        'INSERT OR REPLACE INTO vault_deleted(address,revision) VALUES(?,?)',
        addressOf(context, namespace, key),
        deleted.revision,
      );
    clear();
    return {};
  });
}

type LeaseRow = { caller: string; holder: string; fence: string; expires: number; pending: number | null };
const LEASE_TTL = 30_000;

function addressOf(context: VaultStoreContext, namespace: string, key: string) {
  return JSON.stringify([context.org, context.member ?? null, namespace, key]);
}

function leaseAt(context: VaultStoreContext, namespace: string, key: string) {
  const address = addressOf(context, namespace, key);
  const row = context.sql
    .exec<LeaseRow>('SELECT caller,holder,fence,expires,pending FROM vault_leases WHERE address=?', address)
    .toArray()[0];
  return { address, row };
}

function requireFence(context: VaultStoreContext, row: LeaseRow | undefined, request: VaultAccountRequest): LeaseRow {
  if (!row || row.expires <= Date.now()) throw new VaultError({ code: 'expired' });
  if (
    !context.caller ||
    row.caller !== context.caller ||
    row.holder !== request.holderId ||
    row.fence !== request.fence
  )
    throw new VaultError({ code: 'denied' });
  return row;
}

/** No await between this check, the CAS and clearing quarantine: one Durable Object SQL turn. */
function authorizeWrite(context: VaultStoreContext, namespace: string, key: string, request?: VaultAccountRequest) {
  context.assertActive();
  const { address, row } = leaseAt(context, namespace, key);
  if (request) requireFence(context, row, request);
  else if (row && row.expires > Date.now()) throw new VaultError({ code: 'locked' });
  return () => {
    if (row?.pending != null) context.sql.exec('UPDATE vault_leases SET pending=NULL WHERE address=?', address);
  };
}

function coordinate(
  context: VaultStoreContext,
  namespace: string,
  key: string,
  request: VaultAccountRequest,
): VaultAccountAnswer {
  const { sql, caller } = context;
  const { action, holderId, expectRevision } = request;
  if (!caller) throw new VaultError({ code: 'denied' });
  if (typeof holderId !== 'string' || !holderId || holderId.length > 128) throw new VaultError({ code: 'invalid' });
  const { address, row } = leaseAt(context, namespace, key);
  const expiresAt = Date.now() + LEASE_TTL;
  if (action === 'acquire') {
    if (row && row.expires > Date.now()) throw new VaultError({ code: 'locked' });
    const fence = crypto.randomUUID();
    sql.exec(
      'INSERT INTO vault_leases(address,caller,holder,fence,expires) VALUES(?,?,?,?,?) ON CONFLICT(address) DO UPDATE SET caller=excluded.caller,holder=excluded.holder,fence=excluded.fence,expires=excluded.expires',
      address,
      caller,
      holderId,
      fence,
      expiresAt,
    );
    return { ok: true, lease: { holderId, fence, expiresAt } };
  }
  if (action !== 'renew' && action !== 'release' && action !== 'redeem') throw new VaultError({ code: 'unsupported' });
  const current = requireFence(context, row, request);
  if (action === 'release') {
    if (current.pending === null) sql.exec('DELETE FROM vault_leases WHERE address=?', address);
    else sql.exec('UPDATE vault_leases SET expires=0 WHERE address=?', address);
    return { ok: true, lease: null };
  }
  if (action === 'renew') {
    sql.exec('UPDATE vault_leases SET expires=? WHERE address=?', expiresAt, address);
    return { ok: true, lease: { holderId, fence: current.fence, expiresAt } };
  }
  // Mark before provider contact. Neither expiration nor release authorizes another attempt.
  assertRevision(expectRevision);
  const { table, where, owner } = scope(context);
  const entry = sql
    .exec<{ revision: number }>(
      `SELECT revision FROM ${table} WHERE ${where}namespace=? AND key=?`,
      ...owner,
      namespace,
      key,
    )
    .toArray()[0];
  if (!entry || entry.revision !== expectRevision) throw new VaultError({ code: 'conflict' });
  if (current.pending !== null) throw new VaultError({ code: 'uncertain' });
  sql.exec('UPDATE vault_leases SET pending=? WHERE address=?', expectRevision, address);
  return { ok: true };
}

/** Shared by authenticated host proofs, trusted session RPC and the settings adapter. */
export async function vaultRequest(
  context: VaultStoreContext,
  operation: VaultAccountOperation,
  request: VaultAccountRequest,
): Promise<VaultAccountAnswer> {
  if (request?.version !== VAULT_ACCOUNT_VERSION) return { ok: false, code: 'unsupported' };
  try {
    context.assertActive();
    const { namespace = '', key = '', expectRevision, value, action } = request;
    let result: VaultAccountAnswer;
    switch (operation) {
      case 'vault.list':
        result = await vaultList(context);
        break;
      case 'vault.get': {
        const read = await vaultGet(context, namespace, key);
        result = read.ok && !read.record ? { ok: true, missing: true } : read;
        break;
      }
      case 'vault.put':
        if (value === undefined || request.fence !== undefined || request.holderId !== undefined)
          throw new VaultError({ code: 'invalid' });
        result = await vaultPut(context, namespace, key, value, { expectRevision });
        break;
      case 'vault.delete':
        if (expectRevision === null || request.fence !== undefined || request.holderId !== undefined)
          throw new VaultError({ code: 'invalid' });
        result = await vaultDelete(context, namespace, key, { expectRevision });
        break;
      case 'vault.lease':
        assertKey(context);
        if (action === 'probe') {
          result = { ok: true };
          break;
        }
        assertEntryName(namespace, key);
        if (action === 'commit') {
          if (value === undefined || expectRevision === undefined) throw new VaultError({ code: 'invalid' });
          result = await vaultPut(context, namespace, key, value, { expectRevision }, request);
        } else if (action === 'remove') {
          if (expectRevision == null) throw new VaultError({ code: 'invalid' });
          result = await vaultDelete(context, namespace, key, { expectRevision }, request);
        } else result = coordinate(context, namespace, key, request);
        break;
      default:
        throw new VaultError({ code: 'unsupported' });
    }
    context.assertActive();
    return result.ok ? { ...result, version: VAULT_ACCOUNT_VERSION } : result;
  } catch (error) {
    return { ok: false, code: error instanceof VaultError ? error.code : 'unavailable' };
  }
}
