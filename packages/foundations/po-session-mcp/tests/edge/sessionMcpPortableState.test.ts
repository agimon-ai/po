import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import type { SqliteDatabase } from '@agimon-ai/po-persist/sqlite';
import { Effect, Path } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { sessionMcpPreview } from '../../src/services/sessionMcpActivity/calls';
import { createSessionMcpConversationStore } from '../../src/services/sessionMcpConversations';
import { fileSystemSessionMcpDirectories } from '../../src/services/sessionMcpFiles/fileSystem';
import { createSessionMcpRegistrationStore } from '../../src/services/sessionMcpRegistrationStore';
import { createFileSystemSessionMcpState as createState } from '../../src/services/sessionMcpState';
import type { SessionMcpInvocation } from '../../src/types/sessionMcpActivity';
import { memoryFileSystem } from './fixtures/memoryFileSystem';

const testPath = Effect.runSync(Effect.provide(Path.Path, Path.layer));

const STATE_DIR = '/virtual/home/.po/session-mcp';
const REGISTRATIONS = `${STATE_DIR}/session-mcp-registrations.json`;
const CONVERSATIONS = `${STATE_DIR}/session-mcp-conversations.json`;

const createFileSystemSessionMcpState = (options: Omit<Parameters<typeof createState>[0], 'path'>) =>
  createState({ path: testPath, ...options });
const roots: string[] = [];
const databases: SqliteDatabase[] = [];
afterEach(async () => {
  for (const database of databases.splice(0)) await database.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function database(file?: string): Promise<SqliteDatabase> {
  let target = file;
  if (target === undefined) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-mcp-ledger-'));
    roots.push(root);
    target = path.join(root, 'do.sqlite');
  }
  const opened = (await openNodeSqliteDatabase(target)) as SqliteDatabase;
  databases.push(opened);
  return opened;
}

const registration = {
  client: {
    clientId: 'client-1',
    name: 'ChatGPT',
    redirectUri: 'https://chatgpt.com/connector/oauth/callback',
    tokenEndpointAuthMethod: 'client_secret_post' as const,
    createdAt: 1,
  },
  secretHash: 'a'.repeat(64),
  workspaceId: 'workspace-1',
  binding: {
    clientId: 'client-1',
    sessionId: 'session-1',
    audience: 'https://po.example/api/workspaces/workspace-1/sessions/session-1/mcp',
    scope: 'session' as const,
    tools: [],
    skills: [],
  },
  verifiedAt: 2,
};

const digest = 'd'.repeat(64);

function invocation(id: string, over: Partial<SessionMcpInvocation> = {}): SessionMcpInvocation {
  return {
    id,
    toolName: 'write',
    startedAt: 10,
    status: 'succeeded',
    input: { path: 'a.txt' },
    clientId: 'client-1',
    parentSessionId: 'parent',
    ...over,
  } as SessionMcpInvocation;
}

describe('session MCP state over an injected file system', () => {
  it('keeps registrations and conversations in the injected files, never on the host disk', async () => {
    const memory = memoryFileSystem();
    const state = await createFileSystemSessionMcpState({
      fs: memory.fileSystem,
      database: await database(),
      stateDir: STATE_DIR,
    });

    expect(await state.registrationStore.save(registration)).toBe(true);
    const reserved = await state.conversationStore.reserve('client-1', 'parent', 'workspace-1', digest);

    expect([...memory.files.keys()].sort()).toEqual([CONVERSATIONS, REGISTRATIONS]);
    expect(fs.existsSync('/virtual')).toBe(false);
    const again = await createFileSystemSessionMcpState({
      fs: memory.fileSystem,
      database: await database(),
      stateDir: STATE_DIR,
    });
    expect(again.registrationStore.registrations()).toEqual([registration]);
    expect(again.conversationStore.list().map((record) => record.id)).toEqual([reserved.id]);
    expect(JSON.parse(memory.files.get(REGISTRATIONS)!)).toMatchObject({ version: 1 });
    expect(memory.files.get(REGISTRATIONS)).not.toContain('client-secret');
  });

  it('writes through a temporary sibling and leaves no temporary file behind', async () => {
    const memory = memoryFileSystem();
    const state = await createFileSystemSessionMcpState({
      fs: memory.fileSystem,
      database: await database(),
      stateDir: STATE_DIR,
    });
    await state.registrationStore.save(registration);
    expect(memory.calls.some((call) => /^renameFile .*\.tmp -> /u.test(call))).toBe(true);
    expect([...memory.files.keys()].some((file) => file.endsWith('.tmp'))).toBe(false);
  });

  it('fails closed when the registrations cannot be read, and never overwrites what it could not read', async () => {
    const memory = memoryFileSystem({ directories: [STATE_DIR] });
    memory.files.set(REGISTRATIONS, JSON.stringify({ version: 1, registrations: [registration] }));
    const notices: string[] = [];
    memory.failOn('readTextFile', 'permission_denied', /registrations/u);
    const state = await createFileSystemSessionMcpState({
      fs: memory.fileSystem,
      database: await database(),
      stateDir: STATE_DIR,
      onNotice: (message) => notices.push(message),
    });

    expect(state.registrationStore.registrations()).toEqual([]);
    expect(await state.registrationStore.save({ ...registration, workspaceId: 'workspace-2' })).toBe(false);
    expect(await state.registrationStore.remove('client-1')).toBe(false);
    expect(JSON.parse(memory.files.get(REGISTRATIONS)!).registrations).toEqual([registration]);
    expect(notices.join('\n')).toContain('could not be read');
  });

  it('refuses invalid registration files exactly as the Node store does', async () => {
    const memory = memoryFileSystem({ directories: [STATE_DIR] });
    memory.files.set(REGISTRATIONS, '{ not json');
    const notices: string[] = [];
    const state = await createFileSystemSessionMcpState({
      fs: memory.fileSystem,
      database: await database(),
      stateDir: STATE_DIR,
      onNotice: (message) => notices.push(message),
    });
    expect(state.registrationStore.registrations()).toEqual([]);
    expect(notices.join('\n')).toContain('are not valid JSON; none will load');
  });

  it('fails closed on unreadable or corrupt conversation bindings instead of starting empty', async () => {
    const unreadable = memoryFileSystem({ directories: [STATE_DIR] });
    unreadable.failOn('readTextFile', 'permission_denied', /conversations/u);
    const first = await createFileSystemSessionMcpState({
      fs: unreadable.fileSystem,
      database: await database(),
      stateDir: STATE_DIR,
    });
    expect(() => first.conversationStore.list()).toThrow('Conversation bindings could not be loaded');
    await expect(first.conversationStore.reserve('client-1', 'parent', 'workspace-1', digest)).rejects.toMatchObject({
      code: 'CONVERSATION_STORE_UNAVAILABLE',
    });

    const corrupt = memoryFileSystem({ directories: [STATE_DIR] });
    corrupt.files.set(CONVERSATIONS, '{"version":1,"bindings":[{"id":"../x"}]}');
    const second = await createFileSystemSessionMcpState({
      fs: corrupt.fileSystem,
      database: await database(),
      stateDir: STATE_DIR,
    });
    expect(() => second.conversationStore.list()).toThrow('Conversation bindings could not be loaded');
    expect(corrupt.files.get(CONVERSATIONS)).toBe('{"version":1,"bindings":[{"id":"../x"}]}');
  });

  it('keeps the previous conversation bindings when a save fails', async () => {
    const memory = memoryFileSystem();
    const state = await createFileSystemSessionMcpState({
      fs: memory.fileSystem,
      database: await database(),
      stateDir: STATE_DIR,
    });
    const first = await state.conversationStore.reserve('client-1', 'parent', 'workspace-1', digest);
    memory.failOn('renameFile', 'permission_denied', /conversations/u);
    await expect(
      state.conversationStore.reserve('client-1', 'parent', 'workspace-1', 'e'.repeat(64)),
    ).rejects.toMatchObject({ code: 'CONVERSATION_STORE_UNAVAILABLE' });
    expect(state.conversationStore.list().map((record) => record.id)).toEqual([first.id]);
    expect([...memory.files.keys()].some((file) => file.endsWith('.tmp'))).toBe(false);
  });
});

describe('session MCP stores on a host with no local disk', () => {
  it('refuse the local-disk default instead of writing somewhere the host does not have', async () => {
    await expect(createSessionMcpRegistrationStore({ path: testPath, stateDir: STATE_DIR })).rejects.toThrow(
      'no local disk',
    );
    await expect(createSessionMcpConversationStore(testPath, STATE_DIR)).rejects.toThrow('no local disk');
  });
});

describe('session MCP directories over an injected file system', () => {
  const memory = () =>
    memoryFileSystem({
      directories: ['/virtual/real', '/virtual/real/child'],
      links: { '/virtual/link': '/virtual/real' },
    });

  it('resolves through links and keeps a missing tail verbatim', async () => {
    const directories = fileSystemSessionMcpDirectories(memory().fileSystem);
    expect(await directories.resolve('/virtual/link')).toBe('/virtual/real');
    expect(await directories.resolve('/virtual/real/child')).toBe('/virtual/real/child');
    expect(await directories.resolve('/virtual/real/missing')).toBeUndefined();
  });

  it('tells a directory from a file and a missing path, and refuses to guess on other failures', async () => {
    const files = memory();
    files.files.set('/virtual/real/note.txt', 'x');
    const directories = fileSystemSessionMcpDirectories(files.fileSystem);
    expect(await directories.isDirectory('/virtual/real/child')).toBe(true);
    expect(await directories.isDirectory('/virtual/real/note.txt')).toBe(false);
    await expect(directories.isDirectory('/virtual/real/missing')).rejects.toThrow();
    expect(await directories.exists('/virtual/real/child')).toBe(true);
    expect(await directories.exists('/virtual/real/missing')).toBe(false);
    files.failOn('canonicalPath', 'permission_denied');
    await expect(directories.resolve('/virtual/real')).rejects.toThrow();
  });
});

describe('session MCP activity ledger over an injected database', () => {
  it('records two sessions apart and pages each newest first without dropping older calls', async () => {
    const memory = memoryFileSystem();
    const state = await createFileSystemSessionMcpState({
      fs: memory.fileSystem,
      database: await database(),
      stateDir: STATE_DIR,
    });
    for (let index = 0; index < 60; index++)
      state.activityStore.record('workspace-a', 'session-a', 'ChatGPT', invocation(`a-${index}`, { startedAt: index }));
    state.activityStore.record('workspace-b', 'session-b', 'Claude', invocation('b-0'));

    const first = await state.activityStore.read('workspace-a', 'session-a');
    expect(first.total).toBe(60);
    expect(first.calls).toHaveLength(50);
    expect(first.calls[0]).toMatchObject({ id: 'a-59', clientName: 'ChatGPT', toolName: 'write', status: 'succeeded' });
    const second = await state.activityStore.read('workspace-a', 'session-a', first.nextBefore);
    expect(second.calls.map((call) => call.id)).toEqual(Array.from({ length: 10 }, (_, i) => `a-${9 - i}`));
    expect(second.nextBefore).toBeUndefined();
    const other = await state.activityStore.read('workspace-b', 'session-b');
    expect(other.total).toBe(1);
    expect(other.calls[0]).toMatchObject({ id: 'b-0', clientName: 'Claude' });
    expect((await state.activityStore.read('workspace-a', 'session-b')).total).toBe(0);
  });

  it('stores bounded, redacted previews exactly as the Node ledger does', async () => {
    const state = await createFileSystemSessionMcpState({
      fs: memoryFileSystem().fileSystem,
      database: await database(),
      stateDir: STATE_DIR,
    });
    const input = { path: 'a.txt', apiKey: 'sk-secret', note: 'Bearer abc.def.ghi' };
    state.activityStore.record(
      'workspace',
      'session',
      'ChatGPT',
      invocation('call', { input, output: { token: 'hidden', ok: true } }),
    );
    const [call] = (await state.activityStore.read('workspace', 'session')).calls;
    expect(call.input).toBe(sessionMcpPreview(input));
    expect(call.input).not.toContain('sk-secret');
    expect(call.output).toBe(sessionMcpPreview({ token: 'hidden', ok: true }));
    expect(call.output).not.toContain('hidden');
  });

  it('persists across a restart and marks a call that was running as interrupted', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-session-mcp-restart-'));
    roots.push(root);
    const file = path.join(root, 'do.sqlite');
    const memory = memoryFileSystem();
    const first = await createFileSystemSessionMcpState({
      fs: memory.fileSystem,
      database: await database(file),
      stateDir: STATE_DIR,
    });
    first.activityStore.record('workspace', 'session', 'ChatGPT', invocation('done'));
    first.activityStore.record('workspace', 'session', 'ChatGPT', invocation('live', { status: 'running' }));
    await first.activityStore.read('workspace', 'session');
    await databases.pop()!.close();

    const second = await createFileSystemSessionMcpState({
      fs: memory.fileSystem,
      database: await database(file),
      stateDir: STATE_DIR,
    });
    const calls = (await second.activityStore.read('workspace', 'session')).calls;
    expect(calls.map((call) => [call.id, call.status])).toEqual([
      ['live', 'interrupted'],
      ['done', 'succeeded'],
    ]);
    expect(calls[0].finishedAt).toEqual(expect.any(Number));
  });

  it('surfaces a failed save on the next read, and closing it leaves the host database open', async () => {
    const real = await database();
    const state = await createFileSystemSessionMcpState({
      fs: memoryFileSystem().fileSystem,
      database: real,
      stateDir: STATE_DIR,
    });
    state.activityStore.record('workspace', 'session', 'ChatGPT', invocation('ok'));
    expect((await state.activityStore.read('workspace', 'session')).total).toBe(1);
    await real.exec('PRAGMA query_only = ON');
    state.activityStore.record('workspace', 'session', 'ChatGPT', invocation('lost'));
    await expect(state.activityStore.read('workspace', 'session')).rejects.toThrow(
      'MCP call history could not be saved. Check the host storage.',
    );
    await state.activityStore.close();
    expect(await real.get<{ one: number }>('SELECT 1 AS one')).toEqual({ one: 1 });
  });
});
