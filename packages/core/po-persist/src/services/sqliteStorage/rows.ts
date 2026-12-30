// How Durable's records map to SQLite: JSON text, and a document's scope and address columns.

import type { DocumentAddress, DocumentCreate, DocumentRecord, PromptReceipt } from '@agimon-ai/po-agent';

/** A value of a stored cell, as Durable's rows hold them. */
export type Cell = string | number | null;

/** Shared by both dialects: a receipt uses a text key, not a record ID. */
const receiptFields = {
  orgId: 'org_id',
  actorId: 'actor_id',
  opId: 'op_id',
  conversationId: 'conversation_id',
  requestDigest: 'request_digest',
  kind: 'kind',
  submissionId: 'submission_id',
  heldId: 'held_id',
  state: 'state',
  outcomeJson: 'outcome_json',
  createdAtMs: 'created_at_ms',
  updatedAtMs: 'updated_at_ms',
  expiresAtMs: 'expires_at_ms',
} as const satisfies Record<keyof PromptReceipt, string>;
const receiptKeys = Object.keys(receiptFields) as (keyof PromptReceipt)[];
export const RECEIPT_COLUMNS = Object.values(receiptFields);
export const RECEIPT_SELECT = receiptKeys.map((key) => `${receiptFields[key]} AS "${key}"`).join(', ');
export const RECEIPT_UPDATE = RECEIPT_COLUMNS.slice(3)
  .map((column) => `${column} = excluded.${column}`)
  .join(', ');
export const receiptRow = (value: PromptReceipt): Cell[] => receiptKeys.map((key) => value[key]);

/** A document's scope as its `scope_kind` and `owner_id` columns. */
export type ScopeColumns = {
  readonly scopeKind: DocumentRecord['scope']['kind'];
  readonly ownerId: number;
};

/** Parses a stored JSON column. */
export const parseJson = <T>(value: string): T => JSON.parse(value) as T;

/** Encodes a value as a stored JSON column. */
export const encodeJson = (value: unknown): string => JSON.stringify(value) as string;

/** A document scope's columns. */
export const scopeColumns = (scope: DocumentRecord['scope']): ScopeColumns => {
  switch (scope.kind) {
    case 'session':
      return { scopeKind: 'session', ownerId: 0 };
    case 'conversation':
      return { scopeKind: 'conversation', ownerId: scope.conversationId };
    case 'task':
      return { scopeKind: 'task', ownerId: scope.taskId };
  }
};

/** A document address's columns, as `documents` stores and indexes them. */
export const addressParts = (address: DocumentAddress | DocumentCreate | DocumentRecord) => {
  const scope = scopeColumns(address.scope);
  return {
    kind: address.kind,
    ...scope,
    family: address.key === undefined ? 0 : 1,
    keyValue: address.key ?? '',
  };
};

/** One string per document address, from its stored columns. */
export const addressColumnsKey = (
  kind: string,
  scopeKind: string,
  ownerId: number,
  family: number,
  keyValue: string,
): string => JSON.stringify([kind, scopeKind, ownerId, family, keyValue]);

/** One string per document address. */
export const addressKey = (address: DocumentAddress | DocumentCreate | DocumentRecord): string => {
  const parts = addressParts(address);
  return addressColumnsKey(parts.kind, parts.scopeKind, parts.ownerId, parts.family, parts.keyValue);
};

/** Whether a document keeps only its current state: its revisions go at each new base and at retirement. */
export const isCurrentOnly = (record: DocumentRecord): boolean =>
  record.scope.kind !== 'conversation' || record.history === 'latest';

/** A document record's `documents` row: id, kind, family, key, scope, owner, created and retired seqs, record. */
export function documentRow(record: DocumentRecord): Cell[] {
  const parts = addressParts(record);
  return [
    record.id,
    parts.kind,
    parts.family,
    parts.keyValue,
    parts.scopeKind,
    parts.ownerId,
    record.createdAt,
    record.retiredAt ?? null,
    encodeJson(record),
  ];
}
