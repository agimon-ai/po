import { createSerialRunner } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

import { SessionMcpConversationError } from '../../dataTypes/SessionMcpConversationError';
import { nodeSessionMcpFiles } from '../sessionMcpFiles';
import type { SessionMcpFiles } from '../sessionMcpFiles/type';

const STORE_FILE = 'session-mcp-conversations.json';
const STORE_VERSION = 1;
const MAX_BINDINGS = 1000;
const MAX_CONVERSATION_BYTES = 1024;
export const CONVERSATION_META_KEY = 'openai/session';
const ID_PATTERN = /^[A-Za-z0-9_-]+$/u;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/u;

export type SessionMcpSetupKind = 'managed-worktree' | 'existing-directory';
export type SessionMcpSetupFailureCode = 'SESSION_WORKTREE_PROVISION_FAILED' | 'SESSION_UNAVAILABLE';

/** Client metadata is a routing hint within an authenticated registration, never authority. */
export function sessionMcpConversationDigest(meta: unknown): string | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined;
  const value = (meta as Record<string, unknown>)[CONVERSATION_META_KEY];
  if (
    typeof value !== 'string' ||
    value.trim() !== value ||
    value.length === 0 ||
    Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
    new TextEncoder().encode(value).byteLength > MAX_CONVERSATION_BYTES
  )
    return undefined;
  return sha256(JSON.stringify(['chatgpt', value]));
}

export interface SessionMcpConversation {
  /** Also the server-reserved target session identity. Never supplied by the model. */
  readonly id: string;
  readonly clientId: string;
  readonly parentSessionId: string;
  readonly parentWorkspaceId: string;
  readonly conversationDigest: string;
  readonly createdAt: string;
  readonly state: 'pending' | 'bound' | 'closed';
  /** Host-selected execution provider. Old records without this field are not assumed to be worktrees. */
  readonly setupKind?: SessionMcpSetupKind;
  /** Public, bounded failure code. Never persist Git stderr or exception text here. */
  readonly failureCode?: SessionMcpSetupFailureCode;
  /** Persisted before checkout or session creation starts. */
  readonly cwd?: string;
  readonly workspaceId?: string;
}

export interface SessionMcpConversationStore {
  list(): readonly SessionMcpConversation[];
  find(clientId: string, parentSessionId: string, digest: string): SessionMcpConversation | undefined;
  reserve(
    clientId: string,
    parentSessionId: string,
    parentWorkspaceId: string,
    digest: string,
  ): Promise<SessionMcpConversation>;
  get(id: string, parentSessionId: string): SessionMcpConversation;
  selectSetup(id: string, parentSessionId: string, kind: SessionMcpSetupKind): Promise<SessionMcpConversation>;
  prepare(id: string, parentSessionId: string, cwd: string): Promise<SessionMcpConversation>;
  fail(id: string, parentSessionId: string, code: SessionMcpSetupFailureCode): Promise<SessionMcpConversation>;
  bind(id: string, parentSessionId: string, workspaceId: string): Promise<SessionMcpConversation>;
  recover(id: string, parentSessionId: string): Promise<SessionMcpConversation>;
  closeSession(sessionId: string): Promise<void>;
  closeClient(clientId: string): Promise<void>;
}

/** How many id characters name a conversation's managed worktree branch and directory. */
const MANAGED_WORKTREE_ID_LENGTH = 12;

function validRecord(path: Path.Path, value: unknown): value is SessionMcpConversation {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<SessionMcpConversation>;
  return (
    typeof record.id === 'string' &&
    ID_PATTERN.test(record.id) &&
    typeof record.clientId === 'string' &&
    ID_PATTERN.test(record.clientId) &&
    typeof record.parentSessionId === 'string' &&
    ID_PATTERN.test(record.parentSessionId) &&
    typeof record.parentWorkspaceId === 'string' &&
    record.parentWorkspaceId.length > 0 &&
    typeof record.conversationDigest === 'string' &&
    DIGEST_PATTERN.test(record.conversationDigest) &&
    typeof record.createdAt === 'string' &&
    Number.isFinite(Date.parse(record.createdAt)) &&
    (record.state === 'pending' || record.state === 'bound' || record.state === 'closed') &&
    (record.setupKind === undefined ||
      record.setupKind === 'managed-worktree' ||
      record.setupKind === 'existing-directory') &&
    (record.failureCode === undefined ||
      record.failureCode === 'SESSION_WORKTREE_PROVISION_FAILED' ||
      record.failureCode === 'SESSION_UNAVAILABLE') &&
    (record.cwd === undefined ||
      (typeof record.cwd === 'string' && path.isAbsolute(record.cwd) && !record.cwd.includes('\0'))) &&
    (record.workspaceId === undefined || (typeof record.workspaceId === 'string' && record.workspaceId.length > 0)) &&
    (record.state !== 'bound' || (record.cwd !== undefined && record.workspaceId !== undefined))
  );
}

/**
 * Records written before setups carried a provider have none, and recovery refuses a setup it
 * cannot attribute, which left every such conversation stuck. A managed conversation worktree is
 * the only setup named `po-conversation-<first 12 id characters>--`, so a record reserving
 * that directory can be attributed to it. Anything else stays unattributed and refused.
 */
function withLegacySetupKind(path: Path.Path, record: SessionMcpConversation): SessionMcpConversation {
  if (record.setupKind !== undefined || record.cwd === undefined) return record;
  const managedName = `po-conversation-${record.id.slice(0, MANAGED_WORKTREE_ID_LENGTH)}--`;
  return path.basename(record.cwd).startsWith(managedName) ? { ...record, setupKind: 'managed-worktree' } : record;
}

function routingKey(
  record: Pick<SessionMcpConversation, 'clientId' | 'parentSessionId' | 'conversationDigest'>,
): string {
  return JSON.stringify([record.clientId, record.parentSessionId, record.conversationDigest]);
}

/**
 * One owning headless host persists these bindings, on the local disk unless `files` says otherwise. Corruption
 * and an unreadable file never become an empty, reusable store.
 */
export async function createSessionMcpConversationStore(
  path: Path.Path,
  stateDir: string,
  files: SessionMcpFiles = nodeSessionMcpFiles(path),
): Promise<SessionMcpConversationStore> {
  const file = path.join(stateDir, STORE_FILE);
  let failure: Error | undefined;
  let current: readonly SessionMcpConversation[] = await load();
  const mutate = createSerialRunner();

  async function load(): Promise<readonly SessionMcpConversation[]> {
    try {
      const text = await files.read(file);
      if (text === undefined) return [];
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== 'object' || parsed === null) throw new Error('Invalid store');
      const stored = parsed as { version?: unknown; bindings?: unknown };
      if (
        stored.version !== STORE_VERSION ||
        !Array.isArray(stored.bindings) ||
        !stored.bindings.every((record) => validRecord(path, record))
      )
        throw new Error('Invalid bindings');
      const records: SessionMcpConversation[] = stored.bindings;
      if (
        records.length > MAX_BINDINGS ||
        new Set(records.map((record) => record.id)).size !== records.length ||
        new Set(records.map(routingKey)).size !== records.length
      )
        throw new Error('Duplicate or excessive bindings');
      return Object.freeze(records.map((record) => Object.freeze(withLegacySetupKind(path, record))));
    } catch {
      failure = new SessionMcpConversationError({
        code: 'CONVERSATION_STORE_UNAVAILABLE',
        message:
          'Conversation bindings could not be loaded. Restore the binding store before using conversation routing.',
      });
      return [];
    }
  }

  function list(): readonly SessionMcpConversation[] {
    if (failure) throw failure;
    return current;
  }

  async function persist(next: readonly SessionMcpConversation[]): Promise<void> {
    list();
    try {
      await files.replace(file, `${JSON.stringify({ version: STORE_VERSION, bindings: next }, null, 2)}\n`);
      current = Object.freeze(next.map((record) => Object.freeze(record)));
    } catch {
      throw new SessionMcpConversationError({
        code: 'CONVERSATION_STORE_UNAVAILABLE',
        message: 'Conversation bindings could not be saved. No new execution target was admitted.',
      });
    }
  }

  function get(id: string, parentSessionId: string): SessionMcpConversation {
    const record = list().find((entry) => entry.id === id && entry.parentSessionId === parentSessionId);
    if (!record || record.state === 'closed')
      throw new SessionMcpConversationError({
        code: 'SESSION_UNAVAILABLE',
        message: 'This conversation binding is unavailable. It will not be recreated automatically.',
      });
    return record;
  }

  async function replace(record: SessionMcpConversation): Promise<SessionMcpConversation> {
    await persist(list().map((entry) => (entry.id === record.id ? record : entry)));
    return get(record.id, record.parentSessionId);
  }

  return {
    list,
    get,
    find: (clientId, parentSessionId, digest) =>
      list().find(
        (record) =>
          record.clientId === clientId &&
          record.parentSessionId === parentSessionId &&
          record.conversationDigest === digest,
      ),
    reserve: (clientId, parentSessionId, parentWorkspaceId, digest) =>
      mutate(async () => {
        const existing = list().find(
          (record) =>
            record.clientId === clientId &&
            record.parentSessionId === parentSessionId &&
            record.conversationDigest === digest,
        );
        if (existing) return existing;
        if (list().length >= MAX_BINDINGS)
          throw new SessionMcpConversationError({
            code: 'CONVERSATION_LIMIT_REACHED',
            message: 'The conversation binding limit has been reached. Use a dedicated session connection.',
          });
        const record: SessionMcpConversation = {
          id: crypto.randomUUID(),
          clientId,
          parentSessionId,
          parentWorkspaceId,
          conversationDigest: digest,
          createdAt: new Date().toISOString(),
          state: 'pending',
        };
        if (!validRecord(path, record))
          throw new SessionMcpConversationError({
            code: 'INVALID_CONVERSATION',
            message: 'Invalid conversation identity.',
          });
        await persist([...list(), record]);
        return get(record.id, parentSessionId);
      }),
    selectSetup: (id, parentSessionId, kind) =>
      mutate(async () => {
        const record = get(id, parentSessionId);
        if (record.setupKind === kind)
          return record.failureCode === undefined ? record : replace({ ...record, failureCode: undefined });
        if (record.setupKind !== undefined && (record.cwd !== undefined || record.state === 'bound'))
          throw new SessionMcpConversationError({
            code: 'SESSION_TARGET_FIXED',
            message: 'An initialized setup cannot change its provider.',
            bindingId: id,
          });
        if (record.setupKind === undefined && record.cwd !== undefined)
          throw new SessionMcpConversationError({
            code: 'SESSION_TARGET_FIXED',
            message: 'This existing setup has no verified provider. Recover it without changing its ownership.',
            bindingId: id,
          });
        return replace({ ...record, setupKind: kind, failureCode: undefined });
      }),
    prepare: (id, parentSessionId, cwd) =>
      mutate(async () => {
        const record = get(id, parentSessionId);
        if (!path.isAbsolute(cwd) || cwd.includes('\0'))
          throw new Error('A canonical absolute execution directory is required.');
        if (record.cwd !== undefined && record.cwd !== cwd)
          throw new SessionMcpConversationError({
            code: 'SESSION_TARGET_FIXED',
            message: 'This conversation already reserved a different execution directory. Recover that setup instead.',
            bindingId: id,
          });
        if (record.cwd === cwd) return record;
        return replace({ ...record, cwd });
      }),
    fail: (id, parentSessionId, code) =>
      mutate(async () => {
        const record = get(id, parentSessionId);
        if (record.state !== 'pending' || record.failureCode === code) return record;
        return replace({ ...record, failureCode: code });
      }),
    bind: (id, parentSessionId, workspaceId) =>
      mutate(async () => {
        const record = get(id, parentSessionId);
        if (!record.cwd || !workspaceId) throw new Error('A prepared directory and admitted workspace are required.');
        if (record.state === 'bound') {
          if (record.workspaceId !== workspaceId) throw new Error('The bound workspace cannot change.');
          return record;
        }
        return replace({ ...record, state: 'bound', workspaceId, failureCode: undefined });
      }),
    recover: (id, parentSessionId) =>
      mutate(async () => {
        const record = list().find((entry) => entry.id === id && entry.parentSessionId === parentSessionId);
        if (!record)
          throw new SessionMcpConversationError({
            code: 'SESSION_UNAVAILABLE',
            message: 'This conversation binding is unavailable.',
          });
        return replace({ ...record, state: 'pending' });
      }),
    closeSession: (sessionId) =>
      mutate(async () => {
        const next = list().map((record): SessionMcpConversation =>
          record.id === sessionId || record.parentSessionId === sessionId ? { ...record, state: 'closed' } : record,
        );
        if (next.some((record, index) => record !== current[index])) await persist(next);
      }),
    closeClient: (clientId) =>
      mutate(async () => {
        const next = list().map((record): SessionMcpConversation =>
          record.clientId === clientId ? { ...record, state: 'closed' } : record,
        );
        if (next.some((record, index) => record !== current[index])) await persist(next);
      }),
  };
}
