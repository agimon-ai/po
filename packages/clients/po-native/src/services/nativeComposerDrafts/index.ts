import {
  type ComposerEnvelope,
  composerPayloadDigest,
  createComposerRequestId,
  sameComposerAccount,
  validComposerEnvelope,
} from '@agimon-ai/po-web-dashboard/core';
import type { Store } from '@tanstack/store';

import { nativeLogger } from '../nativeLogger';

export interface NativeDraftScope extends Pick<
  ComposerEnvelope,
  'accountKey' | 'hostId' | 'sessionId' | 'workspaceId' | 'audienceRevision' | 'participationRevision'
> {
  partition?: string;
  destination: 'assistant' | 'people_only';
}

// Only plain text can be resumed. Neither staged files nor journal excerpts may be
// flattened into an assistant prompt when the app is restarted.
interface StoredComposerDraftV2 extends ComposerEnvelope {
  partition?: string;
  deliveryState: 'draft';
  text: string;
}

interface Database {
  execAsync(sql: string): Promise<void>;
  getFirstAsync<T>(sql: string, ...params: string[]): Promise<T | null>;
  runAsync(sql: string, ...params: string[]): Promise<unknown>;
}
const ttl = 24 * 60 * 60 * 1000;
const table = 'po_composer_drafts';

function key(
  scope: { partition?: string } & Pick<
    ComposerEnvelope,
    'accountKey' | 'hostId' | 'workspaceId' | 'sessionId' | 'destination'
  >,
) {
  return JSON.stringify([
    'v3',
    scope.partition ?? 'paired',
    scope.accountKey.userId,
    scope.accountKey.orgId,
    scope.hostId,
    scope.workspaceId,
    scope.sessionId,
    scope.destination,
  ]);
}
export function canTransferNativeDraft(text: string, protectedDestination: boolean) {
  return !protectedDestination && !/^\s*>/mu.test(text);
}

async function restore(db: Database, scope: NativeDraftScope, value: string) {
  let draft: StoredComposerDraftV2;
  try {
    draft = JSON.parse(value);
  } catch {
    return;
  }
  if (!validComposerEnvelope(draft)) return;
  if (!sameComposerAccount(draft.accountKey, scope.accountKey)) {
    await db.runAsync(`DELETE FROM ${table} WHERE key = ?`, key(scope));
    return;
  }
  if (
    draft.deliveryState !== 'draft' ||
    key(draft) !== key(scope) ||
    draft.audienceRevision !== scope.audienceRevision ||
    draft.participationRevision !== scope.participationRevision ||
    draft.targetProfileId !== null ||
    draft.targetProfileVersion !== null ||
    draft.quotes.length ||
    draft.attachments.length ||
    typeof draft.text !== 'string' ||
    (scope.destination === 'assistant' && !canTransferNativeDraft(draft.text, false)) ||
    !Number.isSafeInteger(draft.createdAt) ||
    draft.createdAt > Date.now() ||
    draft.expiresAt !== draft.createdAt + ttl ||
    draft.expiresAt <= Date.now() ||
    typeof draft.clientRequestId !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(draft.clientRequestId) ||
    draft.payloadDigest !== composerPayloadDigest(draft, draft.text)
  )
    return;
  return draft.text;
}

export function createNativeComposerDrafts(open: () => Promise<Database>) {
  let connection: Promise<Database> | undefined;
  let pending = Promise.resolve();
  function serialized<T>(work: (db: Database) => Promise<T>) {
    const result = pending.then(async () => {
      connection ??= open().then(async (db) => {
        await db.execAsync(
          `CREATE TABLE IF NOT EXISTS ${table} (key TEXT PRIMARY KEY NOT NULL,host TEXT NOT NULL,value TEXT NOT NULL)`,
        );
        return db;
      });
      return work(await connection);
    });
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  return {
    load(scope: NativeDraftScope) {
      return serialized(async (db) => {
        const row = await db.getFirstAsync<{ value: string }>(`SELECT value FROM ${table} WHERE key = ?`, key(scope));
        return row ? restore(db, scope, row.value) : undefined;
      });
    },
    save(scope: NativeDraftScope, text: string) {
      return serialized(async (db) => {
        if (
          !text ||
          (scope.destination === 'assistant' && !canTransferNativeDraft(text, false)) ||
          new TextEncoder().encode(text).length > 65536
        ) {
          await db.runAsync(`DELETE FROM ${table} WHERE key = ?`, key(scope));
          return;
        }
        const createdAt = Date.now();
        const expiresAt = createdAt + ttl;
        const clientRequestId = createComposerRequestId();
        const draft: Omit<StoredComposerDraftV2, 'payloadDigest'> = {
          ...scope,
          schemaVersion: 2,
          deliveryState: 'draft',
          text,
          quotes: [],
          attachments: [],
          targetProfileId: null,
          targetProfileVersion: null,
          createdAt,
          expiresAt,
          clientRequestId,
        };
        await db.runAsync(
          `INSERT OR REPLACE INTO ${table} (key,host,value) VALUES (?,?,?)`,
          key(scope),
          scope.hostId,
          JSON.stringify({ ...draft, payloadDigest: composerPayloadDigest(draft, text) }),
        );
      });
    },
    purge(hostId?: string) {
      return serialized(async (db) => {
        if (hostId === undefined) await db.runAsync(`DELETE FROM ${table}`);
        else await db.runAsync(`DELETE FROM ${table} WHERE host = ?`, hostId);
      });
    },
  };
}

export const nativeComposerDrafts = createNativeComposerDrafts(async () => {
  const { openDatabaseAsync } = await import('expo-sqlite');
  return openDatabaseAsync('po-composer-drafts.db');
});

// The app keeps the same in-memory store across navigation. Do not adopt a
// previous actor's draft or silently retarget it to a different audience.
const owners = new WeakMap<Store<Record<string, string>>, Map<string, NativeDraftScope>>();

/** A late disk read must never overwrite typing, restore a cleared draft, or cross an account change. */
export function bindAssistantDraft(
  drafts: Store<Record<string, string>>,
  sessionId: string,
  scope: NativeDraftScope,
  current: () => boolean,
  storage: Pick<typeof nativeComposerDrafts, 'load' | 'save'> = nativeComposerDrafts,
) {
  const assistant = { ...scope, destination: 'assistant' as const };
  const scopes = owners.get(drafts) ?? new Map<string, NativeDraftScope>();
  owners.set(drafts, scopes);
  const prior = scopes.get(sessionId);
  scopes.set(sessionId, assistant);
  if (
    prior &&
    (key(prior) !== key(assistant) ||
      !sameComposerAccount(prior.accountKey, assistant.accountKey) ||
      prior.audienceRevision !== assistant.audienceRevision ||
      prior.participationRevision !== assistant.participationRevision)
  ) {
    drafts.setState((state) => ({ ...state, [sessionId]: '' }));
  }
  const active = () => scopes.get(sessionId) === assistant && current();
  let previous = drafts.state[sessionId] ?? '';
  let edited = false;
  const failed = () => nativeLogger.warn('[po-native] composer draft storage unavailable');
  const subscription = drafts.subscribe(() => {
    const value = drafts.state[sessionId] ?? '';
    if (value === previous || !active()) return;
    previous = value;
    edited = true;
    void storage.save(assistant, value).catch(failed);
  });
  if (!previous)
    void storage
      .load(assistant)
      .then((text) => {
        if (!text || edited || !active()) return;
        previous = text;
        drafts.setState((state) => ({ ...state, [sessionId]: text }));
      })
      .catch(failed);
  return () => {
    edited = true;
    subscription.unsubscribe();
  };
}
