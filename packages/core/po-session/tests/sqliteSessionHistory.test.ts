import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { defineTask, type ConversationId, type EntryId, type Tx } from '@agimon-ai/po-agent';
import { readSessionFileDirectories } from '@agimon-ai/po-core/platform';
import { createHistoryOwnership } from '@agimon-ai/po-host-node';
import {
  DURABLE_BACKGROUND_CONTEXT as context,
  DURABLE_DIRECTORY,
  openSqliteSessionStorage,
  validateDurableSessionFile,
} from '@agimon-ai/po-host-node';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { DurableNavigationDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { listSavedSessionRecords, listSavedSessions, readSavedExecution } from '@agimon-ai/po-persist/history';
import { CURRENT_SQLITE_SCHEMA_VERSION } from '@agimon-ai/po-persist/sqlite';
import { describe, expect, it, vi } from 'vitest';

import { readResumeMetadata, readSavedSelection } from '../src/services/sqliteSessionHistory';

const SubagentAnchorTask = defineTask<null, { phase: 'done' }, null>({
  name: 'test.child.anchor',
  version: 1,
  initial: () => ({ phase: 'done' }),
  phases: {
    done: (_anchor, runtime, context) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context),
  },
  abort: (_anchor, runtime, context) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
});

async function save(root: string, id: string, owner: string, execution: string, name = '') {
  const opened = await openSqliteSessionStorage(
    { sessionsRoot: root, sessionId: id, historyOwnership: createHistoryOwnership() },
    context,
  );
  try {
    await opened.session.commit(async (tx) => {
      const doc = await tx.doc(SessionMetadataDoc);
      doc.workspaceRoot = owner;
      doc.execution = execution;
      doc.name = name;
      const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await tx.appendEntry(conversation.id, {
        kind: 'user',
        model: [{ role: 'user', content: `First request for ${id}`, timestamp: 100 }],
      });
      await tx.appendEntry(conversation.id, {
        kind: 'assistant',
        model: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'Saved reply' }],
            timestamp: 101,
            api: 'test-api',
            provider: 'test-provider',
            model: 'test',
            stopReason: 'stop',
            usage: {
              input: 1,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 2,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          },
        ],
      });
    }, context);
  } finally {
    await opened.session.close(context);
    await opened.historyLease.release();
  }
}

const sessions = (root: string) => createNodePlatform({ sessionsRoot: root }).sessions;

describe('readSavedExecution', () => {
  it('retains valid interaction, preserves legacy absence and refuses invalid stored values', () => {
    const execution = { cwd: '/repo', repoRoot: '/repo', groupingRoot: '/repo', workspaceId: 'workspace' };
    expect(readSavedExecution(JSON.stringify(execution), '/repo')).toEqual(execution);
    for (const interaction of ['interactive', 'unattended']) {
      const stored = { ...execution, interaction };
      expect(readSavedExecution(JSON.stringify(stored), '/repo')).toEqual(stored);
    }
    expect(readSavedExecution(JSON.stringify({ ...execution, interaction: 'automatic' }), '/repo')).toBeUndefined();
  });
});

/** Commits `write` to a journal the way a session would, then releases it so it can be read back. */
async function journal(root: string, id: string, write: (tx: Tx) => Promise<void>) {
  const opened = await openSqliteSessionStorage(
    { sessionsRoot: root, sessionId: id, historyOwnership: createHistoryOwnership() },
    context,
  );
  try {
    await opened.session.commit(write, context);
  } finally {
    await opened.session.close(context);
    await opened.historyLease.release();
  }
}

function projection(revision: number, selection: Record<string, string | number | string[] | null>) {
  return { kind: 'po-context', data: { version: 1, revision, selection, groups: [] } };
}

async function active(tx: Tx): Promise<ConversationId> {
  const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
  (await tx.doc(DurableNavigationDoc)).activeConversationId = conversation.id;
  return conversation.id;
}

const sessionFile = (root: string, id: string) => path.join(root, DURABLE_DIRECTORY, `${id}.sqlite`);

const temporary = async (run: (root: string) => Promise<void>) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'po-saved-selection-'));
  try {
    await run(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
};

describe('readResumeMetadata', () => {
  it('rejects stale placement before returning a saved selection', async () => {
    await temporary(async (root) => {
      const execution = { cwd: '/repo', repoRoot: '/repo', groupingRoot: '/repo', workspaceId: 'workspace' };
      await save(root, 'saved', '/repo', JSON.stringify(execution));
      const owner = { sessionId: 'saved', workspaceRoot: '/repo', workspaceId: 'workspace', groupingRoot: '/repo' };
      const service = sessions(root);
      expect(await readResumeMetadata(service, 'saved', path, owner)).toEqual(
        await readResumeMetadata(service, 'saved', path),
      );
      for (const key of Object.keys(owner)) {
        await expect(readResumeMetadata(service, 'saved', path, { ...owner, [key]: 'other' })).rejects.toThrow(
          'does not belong',
        );
      }
    });
  });
  it('opens once and closes even on invalid metadata or ownership', async () => {
    await temporary(async (root) => {
      const files = { agentDirectory: '/agent', artifactDirectory: '/outputs/saved' };
      await save(root, 'saved', '/repo', JSON.stringify({ files, environment: { private: 'value' } }));
      await save(root, 'invalid', '/repo', JSON.stringify({ files }));
      await fs.copyFile(sessionFile(root, 'saved'), sessionFile(root, 'renamed'));
      const service = sessions(root);
      const open = service.openReadOnly.bind(service);
      const closed = vi.fn();
      const opened = vi.spyOn(service, 'openReadOnly').mockImplementation(async (id, ctx) => {
        const storage = await open(id, ctx);
        const close = storage.close.bind(storage);
        vi.spyOn(storage, 'close').mockImplementation((ctx) => {
          closed(id);
          return close(ctx);
        });
        return storage;
      });
      expect(await readResumeMetadata(service, 'saved', path)).toStrictEqual({
        selection: await readSavedSelection(sessions(root), 'saved'),
        origin: { directories: await readSessionFileDirectories(sessions(root), 'saved', path) },
      });
      await expect(readResumeMetadata(service, 'invalid', path)).rejects.toThrow('artifact directory');
      await expect(readResumeMetadata(service, 'renamed', path)).rejects.toThrow('does not belong');
      expect(opened).toHaveBeenCalledTimes(3);
      expect(closed.mock.calls).toEqual([['saved'], ['invalid'], ['renamed']]);
    });
  });
});

describe('readSavedSelection', () => {
  it('returns the newest projection of the active conversation and leaves the journal untouched', async () => {
    await temporary(async (root) => {
      await journal(root, 'saved', async (tx) => {
        const conversationId = await active(tx);
        await tx.appendEntry(conversationId, projection(1, { preset: 'copilot', domains: ['a'], profile: 'old' }));
        await tx.appendEntry(conversationId, projection(2, { preset: 'review', domains: ['a', 'b'], profile: 'ben' }));
      });
      const before = await fs.readFile(sessionFile(root, 'saved'));
      expect(await readSavedSelection(sessions(root), 'saved')).toEqual({
        preset: 'review',
        domains: ['a', 'b'],
        profile: 'ben',
      });
      expect(await fs.readFile(sessionFile(root, 'saved'))).toEqual(before);
    });
  });

  it('carries the requested profile, including an explicit none', async () => {
    await temporary(async (root) => {
      await journal(root, 'unavailable', async (tx) => {
        const conversationId = await active(tx);
        await tx.appendEntry(
          conversationId,
          projection(1, { preset: 'copilot', domains: [], requestedProfile: 'mabel-cross' }),
        );
      });
      await journal(root, 'none', async (tx) => {
        const conversationId = await active(tx);
        await tx.appendEntry(conversationId, projection(1, { preset: 'copilot', domains: [], profile: 'ben' }));
        await tx.appendEntry(conversationId, projection(2, { preset: 'copilot', domains: [], requestedProfile: null }));
      });
      expect(await readSavedSelection(sessions(root), 'unavailable')).toEqual({
        preset: 'copilot',
        domains: [],
        requestedProfile: 'mabel-cross',
      });
      const saved = await readSavedSelection(sessions(root), 'none');
      expect((await readResumeMetadata(sessions(root), 'none', path)).selection).toEqual(saved);
      expect(saved).toEqual({
        preset: 'copilot',
        domains: [],
        requestedProfile: null,
      });
    });
  });

  it('does not look past a newer valid projection that has no profile', async () => {
    await temporary(async (root) => {
      await journal(root, 'reset', async (tx) => {
        const conversationId = await active(tx);
        await tx.appendEntry(conversationId, projection(1, { preset: 'copilot', domains: [], profile: 'ben' }));
        await tx.appendEntry(conversationId, projection(2, { preset: 'copilot', domains: [] }));
      });
      const saved = await readSavedSelection(sessions(root), 'reset');
      expect(saved).toEqual({ preset: 'copilot', domains: [] });
      expect(saved?.profile).toBeUndefined();
    });
  });

  it('skips a malformed projection and unrelated entries to the newest valid one', async () => {
    await temporary(async (root) => {
      await journal(root, 'malformed', async (tx) => {
        const conversationId = await active(tx);
        await tx.appendEntry(conversationId, projection(1, { preset: 'copilot', domains: [], profile: 'ben' }));
        await tx.appendEntry(conversationId, projection(2, { preset: 'copilot', domains: 'a', profile: 'bad' }));
        await tx.appendEntry(conversationId, projection(3, { preset: 'copilot', domains: [], profile: 7 }));
        await tx.appendEntry(conversationId, { kind: 'po-profile-identity', data: { profile: 'other' } });
        await tx.appendEntry(conversationId, {
          kind: 'pi.user',
          model: [{ role: 'user', content: 'hello', timestamp: 1 }],
        });
      });
      expect(await readSavedSelection(sessions(root), 'malformed')).toEqual({
        preset: 'copilot',
        domains: [],
        profile: 'ben',
      });
    });
  });

  it('returns nothing when no projection or active conversation was saved', async () => {
    await temporary(async (root) => {
      await journal(root, 'empty', async (tx) => {
        await active(tx);
      });
      await journal(root, 'unselected', async (tx) => {
        const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
        await tx.appendEntry(conversation.id, projection(1, { preset: 'copilot', domains: [], profile: 'ben' }));
      });
      expect(await readSavedSelection(sessions(root), 'empty')).toBeUndefined();
      expect(await readSavedSelection(sessions(root), 'unselected')).toBeUndefined();
    });
  });

  it('reads only the active conversation, following a fork and ignoring the abandoned tail', async () => {
    await temporary(async (root) => {
      let source!: ConversationId;
      let kept!: EntryId;
      // A fork reads its source from storage, so the source is committed first.
      await journal(root, 'forked', async (tx) => {
        source = await active(tx);
        kept = (await tx.appendEntry(source, projection(1, { preset: 'copilot', domains: [], profile: 'kept' }))).id;
        await tx.appendEntry(source, projection(2, { preset: 'copilot', domains: [], profile: 'abandoned' }));
      });
      await journal(root, 'forked', async (tx) => {
        const fork = await tx.forkConversation(source, kept, { ownership: { kind: 'ownerless' } });
        (await tx.doc(DurableNavigationDoc)).activeConversationId = fork.id;
        // Another conversation's projection must not leak into this session's selection.
        const other = await tx.createConversation({ ownership: { kind: 'ownerless' } });
        await tx.appendEntry(other.id, projection(9, { preset: 'copilot', domains: [], profile: 'other' }));
      });
      const saved = await readSavedSelection(sessions(root), 'forked');
      expect((await readResumeMetadata(sessions(root), 'forked', path)).selection).toEqual(saved);
      expect(saved).toEqual({
        preset: 'copilot',
        domains: [],
        profile: 'kept',
      });
    });
  });

  it('refuses a journal that is not the requested session and a session that does not exist', async () => {
    await temporary(async (root) => {
      await journal(root, 'real', async (tx) => {
        const conversationId = await active(tx);
        await tx.appendEntry(conversationId, projection(1, { preset: 'copilot', domains: [], profile: 'ben' }));
      });
      await fs.copyFile(sessionFile(root, 'real'), sessionFile(root, 'renamed'));
      await expect(readSavedSelection(sessions(root), 'renamed')).rejects.toThrow('identity');
      await expect(readSavedSelection(sessions(root), 'missing')).rejects.toThrow();
      await expect(fs.access(sessionFile(root, 'missing'))).rejects.toThrow();
    });
  });
});

describe('listSavedSessions', () => {
  it('skips past earlier pages without opening them and stops after enough matching journals', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-history-page-'));
    try {
      const storage = sessions(directory);
      const ids = ['later', 'match', 'before', 'ignored'];
      for (const id of ids) {
        await save(
          directory,
          id,
          '/repo',
          JSON.stringify({ cwd: '/repo', repoRoot: '/repo', groupingRoot: '/repo', workspaceId: 'workspace' }),
          id,
        );
      }
      vi.spyOn(storage, 'list').mockResolvedValue(ids.map((sessionId) => ({ sessionId, updatedAt: 250.5 })));
      const open = vi.spyOn(storage, 'openReadOnly');
      const rows = await listSavedSessions(storage, '/repo', new Set(), 'workspace', undefined, {
        limit: 1,
        include: (id, time) => time === 250 && id > 'before',
        matches: (row) => row.firstMessage.includes('later'),
      });
      expect(rows.map((row) => row.id)).toEqual(['later']);
      expect(open.mock.calls.map(([id]) => id)).toEqual(['ignored', 'later']);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
  it('returns only inactive journals from the requested workspace', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-history-'));
    try {
      for (const [id, owner] of [
        ['saved', '/repo'],
        ['foreign', '/other'],
        ['active', '/repo'],
      ]) {
        await save(
          directory,
          id!,
          owner!,
          JSON.stringify({ cwd: owner, repoRoot: owner, groupingRoot: owner, workspaceId: 'workspace' }),
          id,
        );
      }
      const [saved] = await listSavedSessions(sessions(directory), '/repo', new Set(['active']));
      expect(saved).toEqual(
        expect.objectContaining({ id: 'saved', name: 'saved', firstMessage: 'First request for saved' }),
      );
      expect(saved).not.toHaveProperty('messageCount');
      const closed = await listSavedSessions(sessions(directory), '/repo', new Set());
      expect(closed).toHaveLength(2);
      expect(closed).toEqual(
        expect.arrayContaining(
          ['saved', 'active'].map((id) =>
            expect.objectContaining({
              id,
              firstMessage: `First request for ${id}`,
            }),
          ),
        ),
      );
      expect(await listSavedSessions(sessions(directory), '/other', new Set())).toEqual([
        expect.objectContaining({ id: 'foreign' }),
      ]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('skips one unreadable file and reports it instead of emptying the history', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-history-'));
    try {
      await save(
        directory,
        'saved',
        '/repo',
        JSON.stringify({ cwd: '/repo', repoRoot: '/repo', groupingRoot: '/repo', workspaceId: 'workspace' }),
      );
      await fs.writeFile(path.join(directory, DURABLE_DIRECTORY, 'broken.sqlite'), 'not a database');
      const unreadable: string[] = [];
      expect(
        await listSavedSessions(sessions(directory), '/repo', new Set(), undefined, (id) => unreadable.push(id)),
      ).toEqual([expect.objectContaining({ id: 'saved' })]);
      expect(unreadable).toEqual(['broken']);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('tells a missing file and a file from a newer Po apart from a legacy one', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-history-'));
    try {
      expect(() => validateDurableSessionFile(path.join(directory, 'missing.sqlite'))).toThrow(
        'SQLite session not found: missing',
      );
      const newer = path.join(directory, 'newer.sqlite');
      const database = new DatabaseSync(newer);
      database.exec('CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER)');
      database.prepare('INSERT INTO durable_schema VALUES (1, ?)').run(CURRENT_SQLITE_SCHEMA_VERSION + 1);
      database.close();
      expect(() => validateDurableSessionFile(newer)).toThrow('written by a newer Po');
      const legacy = path.join(directory, 'legacy.sqlite');
      new DatabaseSync(legacy).close();
      expect(() => validateDurableSessionFile(legacy)).toThrow('Unsupported or legacy SQLite session format');
      expect(() => validateDurableSessionFile(legacy)).toThrowError(
        expect.objectContaining({ code: 'PO_SESSION_FORMAT_INCOMPATIBLE' }),
      );
      const writer = new DatabaseSync(legacy);
      try {
        writer.exec('BEGIN EXCLUSIVE');
        expect(() => validateDurableSessionFile(legacy)).toThrowError(expect.objectContaining({ errcode: 5 }));
      } finally {
        writer.close();
      }
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('groups an external worktree without exposing execution paths in history', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-worktree-history-'));
    try {
      for (const [id, execution] of [
        [
          'worktree',
          {
            cwd: '/external/worktree/subdir',
            repoRoot: '/external/worktree',
            workspaceId: 'parent',
            groupingRoot: '/parent',
            parentSessionId: 'parent-session',
            sessionProvenance: 'worktree',
          },
        ],
        [
          'foreign',
          {
            cwd: '/external/other',
            repoRoot: '/external/other',
            workspaceId: 'other',
            groupingRoot: '/other',
          },
        ],
      ] as const) {
        await save(directory, id, execution.repoRoot, JSON.stringify(execution));
      }
      const records = await listSavedSessionRecords(sessions(directory), '/parent', new Set(), 'parent');
      expect(records).toEqual([
        expect.objectContaining({
          summary: expect.objectContaining({ id: 'worktree' }),
          execution: expect.objectContaining({ cwd: '/external/worktree/subdir', repoRoot: '/external/worktree' }),
        }),
      ]);
      expect(await listSavedSessions(sessions(directory), '/parent', new Set(), 'parent')).toEqual([
        records[0]!.summary,
      ]);
      expect(JSON.stringify(records[0]!.summary)).not.toContain('/external/worktree');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('summarizes the session without the conversations of its children', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-history-children-'));
    try {
      const execution = JSON.stringify({ cwd: '/repo', repoRoot: '/repo', groupingRoot: '/repo', workspaceId: 'w' });
      await save(directory, 'parent', '/repo', execution);
      const opened = await openSqliteSessionStorage(
        {
          sessionsRoot: directory,
          sessionId: 'parent',
          historyOwnership: createHistoryOwnership(),
        },
        context,
      );
      try {
        await opened.session.commit(async (tx) => {
          const [owner] = (await tx.scanConversations({}, 1)).items;
          const anchor = await tx.createTask(SubagentAnchorTask, null, {
            ownership: { kind: 'conversation' },
            conversationId: owner!.id,
            background: true,
          });
          const child = await tx.createConversation({ ownership: { kind: 'task', taskId: anchor } });
          await tx.appendEntry(child.id, {
            kind: 'user',
            model: [{ role: 'user', content: 'Child task', timestamp: 200 }],
          });
        }, context);
      } finally {
        await opened.session.close(context);
        await opened.historyLease.release();
      }
      expect(await listSavedSessions(sessions(directory), '/repo', new Set())).toEqual([
        expect.objectContaining({ id: 'parent', firstMessage: 'First request for parent' }),
      ]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('does not reinterpret malformed execution metadata as a legacy journal', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-history-invalid-'));
    try {
      await save(directory, 'malformed', '/parent', '{ broken');
      // An alpha.10 child file: its own runtime wrote the metadata, so `execution` kept its empty initial value.
      await save(directory, 'alpha10-child', '/parent', '');
      expect(await listSavedSessionRecords(sessions(directory), '/parent', new Set(), 'parent')).toEqual([]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
