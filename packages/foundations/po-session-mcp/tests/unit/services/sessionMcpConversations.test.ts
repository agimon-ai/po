import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { Path } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createSessionMcpConversationStore as createRawConversationStore,
  sessionMcpConversationDigest,
} from '../../../src/services/sessionMcpConversations';
import { fileSystemSessionMcpFiles } from '../../../src/services/sessionMcpFiles/fileSystem';
import type { SessionMcpFiles } from '../../../src/services/sessionMcpFiles/type';

const testPath = createNodePlatform().path;
const testFiles = fileSystemSessionMcpFiles(testPath, new NodeExecutionEnv({ cwd: os.tmpdir() }));
const createSessionMcpConversationStore = (
  storePath: Path.Path,
  stateDir: string,
  files: SessionMcpFiles = testFiles,
) => createRawConversationStore(storePath, stateDir, files);

const roots: string[] = [];
function directory(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-conversations-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const digest = (value: string): string => sessionMcpConversationDigest({ 'openai/session': value })!;

describe('conversation routing state', () => {
  it('accepts only bounded exact conversation metadata and never persists its raw value', async () => {
    for (const meta of [
      undefined,
      null,
      [],
      {},
      { 'openai/session': '' },
      { 'openai/session': ' a' },
      { 'openai/session': 'a\n' },
      { 'openai/session': 42 },
      { 'openai/session': 'x'.repeat(1025) },
    ])
      expect(sessionMcpConversationDigest(meta)).toBeUndefined();
    expect(digest('chat-a')).toMatch(/^[a-f0-9]{64}$/u);
    expect(digest('chat-a')).not.toBe(digest('chat-b'));
    const root = directory();
    await (
      await createSessionMcpConversationStore(testPath, root)
    ).reserve('client', 'parent', 'workspace', digest('private-chat-id'));
    expect(fs.readFileSync(path.join(root, 'session-mcp-conversations.json'), 'utf8')).not.toContain('private-chat-id');
  });

  // Records written before setups carried a provider were refused on recovery forever.
  it('attributes a legacy record reserving its managed conversation worktree, and nothing else', async () => {
    const root = directory();
    const managed = '0bbda5df-eaae-4e93-a074-691492a6a8fb';
    const chosen = '1ccda5df-eaae-4e93-a074-691492a6a8fb';
    const legacy = (id: string, cwd: string, chat: string) => ({
      id,
      clientId: 'client',
      parentSessionId: 'parent',
      parentWorkspaceId: 'workspace',
      conversationDigest: digest(chat),
      createdAt: '2026-09-25T08:01:19.525Z',
      state: 'pending',
      cwd,
    });
    fs.writeFileSync(
      path.join(root, 'session-mcp-conversations.json'),
      JSON.stringify({
        version: 1,
        bindings: [
          legacy(managed, '/home/.po/git/worktrees/repo--1/po-conversation-0bbda5df-eaa--3ecb6da9', 'a'),
          legacy(chosen, '/home/projects/chosen-directory', 'b'),
        ],
      }),
    );
    const store = await createSessionMcpConversationStore(testPath, root);

    expect(store.get(managed, 'parent').setupKind).toBe('managed-worktree');
    expect((await store.selectSetup(managed, 'parent', 'managed-worktree')).setupKind).toBe('managed-worktree');
    expect(store.get(chosen, 'parent').setupKind).toBeUndefined();
    await expect(async () => await store.selectSetup(chosen, 'parent', 'managed-worktree')).rejects.toThrow(
      'no verified provider',
    );
  });

  it('uses the injected Windows paths for both the state file and legacy worktree recognition', async () => {
    const win = Path.make({ ...testPath, ...path.win32 });
    const root = 'C:\\private\\state';
    const id = '0bbda5df-eaae-4e93-a074-691492a6a8fb';
    const cwd = 'D:\\worktrees\\po-conversation-0bbda5df-eaa--3ecb6da9';
    const store = await createSessionMcpConversationStore(win, root, {
      async read(file) {
        expect(file).toBe(path.win32.join(root, 'session-mcp-conversations.json'));
        return JSON.stringify({
          version: 1,
          bindings: [
            {
              id,
              clientId: 'client',
              parentSessionId: 'parent',
              parentWorkspaceId: 'workspace',
              conversationDigest: digest('chat'),
              createdAt: '2026-09-25T08:01:19.525Z',
              state: 'pending',
              cwd,
            },
          ],
        });
      },
      async replace() {
        throw new Error('Unexpected write');
      },
    });
    expect(store.get(id, 'parent').setupKind).toBe('managed-worktree');
  });

  it('reserves once, separates registrations, and reloads the same association', async () => {
    const root = directory();
    const store = await createSessionMcpConversationStore(testPath, root);
    const first = await store.reserve('client-a', 'parent', 'workspace', digest('chat'));
    expect(await store.reserve('client-a', 'parent', 'workspace', digest('chat'))).toEqual(first);
    expect((await store.reserve('client-b', 'parent', 'workspace', digest('chat'))).id).not.toBe(first.id);
    expect((await store.reserve('client-a', 'other-parent', 'workspace', digest('chat'))).id).not.toBe(first.id);
    expect(
      (await createSessionMcpConversationStore(testPath, root)).find('client-a', 'parent', digest('chat')),
    ).toEqual(first);
    expect(() => store.get(first.id, 'other-parent')).toThrow('unavailable');
  });

  it('fixes the directory before binding and preserves closed tombstones', async () => {
    const root = directory();
    const store = await createSessionMcpConversationStore(testPath, root);
    const first = await store.reserve('client', 'parent', 'workspace', digest('chat'));
    await expect(async () => await store.bind(first.id, 'parent', 'target')).rejects.toThrow('prepared');
    const cwd = path.join(root, 'checkout');
    await store.prepare(first.id, 'parent', cwd);
    await expect(async () => await store.prepare(first.id, 'parent', path.join(root, 'elsewhere'))).rejects.toThrow(
      'different',
    );
    expect((await store.bind(first.id, 'parent', 'target')).state).toBe('bound');
    expect((await store.bind(first.id, 'parent', 'target')).cwd).toBe(cwd);
    await expect(async () => await store.bind(first.id, 'parent', 'another')).rejects.toThrow('cannot change');
    await store.closeSession(first.id);
    expect(await store.reserve('client', 'parent', 'workspace', digest('chat'))).toMatchObject({
      id: first.id,
      state: 'closed',
    });
    await expect(async () =>
      (await createSessionMcpConversationStore(testPath, root)).get(first.id, 'parent'),
    ).rejects.toThrow('unavailable');
  });

  it('persists trusted setup kind and bounded failures without changing legacy bindings', async () => {
    const root = directory();
    const store = await createSessionMcpConversationStore(testPath, root);
    const worktree = await store.reserve('client', 'parent', 'workspace', digest('worktree'));
    const legacy = await store.reserve('client', 'parent', 'workspace', digest('legacy'));
    expect(legacy.setupKind).toBeUndefined();
    await store.selectSetup(worktree.id, 'parent', 'managed-worktree');
    await store.prepare(worktree.id, 'parent', path.join(root, 'worktree'));
    await expect(async () => await store.selectSetup(worktree.id, 'parent', 'existing-directory')).rejects.toThrow(
      'cannot change',
    );
    await expect(store.selectSetup(legacy.id, 'parent', 'managed-worktree')).resolves.toBeDefined();
    await store.fail(worktree.id, 'parent', 'SESSION_WORKTREE_PROVISION_FAILED');
    expect((await createSessionMcpConversationStore(testPath, root)).get(worktree.id, 'parent')).toMatchObject({
      setupKind: 'managed-worktree',
      failureCode: 'SESSION_WORKTREE_PROVISION_FAILED',
      state: 'pending',
    });
    expect((await store.selectSetup(worktree.id, 'parent', 'managed-worktree')).failureCode).toBeUndefined();
    await store.fail(worktree.id, 'parent', 'SESSION_WORKTREE_PROVISION_FAILED');
    expect((await store.bind(worktree.id, 'parent', 'workspace')).failureCode).toBeUndefined();
    expect((await store.fail(worktree.id, 'parent', 'SESSION_UNAVAILABLE')).state).toBe('bound');
  });

  it('reloads a failed binding closed with its session without reopening the conversation', async () => {
    const root = directory();
    const store = await createSessionMcpConversationStore(testPath, root);
    const record = await store.reserve('client', 'parent', 'workspace', digest('failed-chat'));
    await store.fail(record.id, 'parent', 'SESSION_WORKTREE_PROVISION_FAILED');
    await store.closeSession(record.id);

    const reopened = await createSessionMcpConversationStore(testPath, root);
    expect(reopened.list()).toMatchObject([{ id: record.id, state: 'closed' }]);
    expect(() => reopened.get(record.id, 'parent')).toThrow('unavailable');
  });

  it('rejects ambiguous prepared legacy setup and malformed optional metadata without losing evidence', async () => {
    const root = directory();
    const store = await createSessionMcpConversationStore(testPath, root);
    const legacy = await store.reserve('client', 'parent', 'workspace', digest('legacy'));
    await store.prepare(legacy.id, 'parent', path.join(root, 'checkout'));
    await expect(async () => await store.selectSetup(legacy.id, 'parent', 'managed-worktree')).rejects.toThrow(
      'no verified provider',
    );
    await expect(async () => await store.selectSetup(legacy.id, 'parent', 'existing-directory')).rejects.toThrow(
      'no verified provider',
    );
    const file = path.join(root, 'session-mcp-conversations.json');
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(
      file,
      original.replace('"state": "pending"', '"state": "pending", "failureCode": "raw git error"'),
    );
    await expect(async () => (await createSessionMcpConversationStore(testPath, root)).list()).rejects.toThrow(
      'could not be loaded',
    );
    expect(fs.readFileSync(file, 'utf8')).toContain('raw git error');
  });

  it('fails closed on corruption and duplicate bindings without overwriting evidence', async () => {
    const root = directory();
    const file = path.join(root, 'session-mcp-conversations.json');
    fs.writeFileSync(file, 'broken');
    const store = await createSessionMcpConversationStore(testPath, root);
    await expect(async () => await store.reserve('client', 'parent', 'workspace', digest('chat'))).rejects.toThrow(
      'could not be loaded',
    );
    expect(fs.readFileSync(file, 'utf8')).toBe('broken');
    fs.rmSync(file);
    const first = await (
      await createSessionMcpConversationStore(testPath, root)
    ).reserve('client', 'parent', 'workspace', digest('chat'));
    fs.writeFileSync(file, JSON.stringify({ version: 1, bindings: [first, first] }));
    await expect(async () => (await createSessionMcpConversationStore(testPath, root)).list()).rejects.toThrow(
      'could not be loaded',
    );
  });

  it('does not publish a reservation after a persistence failure', async () => {
    const root = directory();
    const state = path.join(root, 'state');
    const store = await createSessionMcpConversationStore(testPath, state);
    fs.writeFileSync(state, 'not a directory');
    await expect(async () => await store.reserve('client', 'parent', 'workspace', digest('chat'))).rejects.toThrow(
      'could not be saved',
    );
    expect(store.list()).toEqual([]);
  });

  it('revokes only the selected registration and closes all bindings owned by a removed parent', async () => {
    const store = await createSessionMcpConversationStore(testPath, directory());
    const a = await store.reserve('a', 'parent', 'workspace', digest('chat'));
    const b = await store.reserve('b', 'parent', 'workspace', digest('chat'));
    await store.closeClient('a');
    expect(() => store.get(a.id, 'parent')).toThrow('unavailable');
    expect(store.get(b.id, 'parent').state).toBe('pending');
    await store.closeSession('parent');
    expect(() => store.get(b.id, 'parent')).toThrow('unavailable');
  });
});
