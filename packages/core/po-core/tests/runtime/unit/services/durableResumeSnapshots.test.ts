import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createSession, MemoryStorage, type EntryId, type Storage } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { SqliteStorage } from '@agimon-ai/po-persist/sqlite';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import { createResumeSnapshots } from '../../../../src/services/durableResumeSnapshots';

const assistant = (ids: string[] = []): AssistantMessage => ({
  role: 'assistant',
  api: 'test',
  provider: 'test',
  model: 'test',
  timestamp: 1,
  stopReason: 'stop',
  content: ids.map((id) => ({ type: 'toolCall', id, name: 'test', arguments: {} })),
  usage: {
    input: 10,
    output: 5,
    cacheRead: 3,
    cacheWrite: 2,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});
const valid = (data: unknown) => data === null || typeof data === 'number';
const custom = (data: number | null | string | boolean, customType = 'feature') => ({
  kind: 'po.entry',
  data: { type: 'custom', customType, data },
});
async function setup(backend: Storage = new MemoryStorage()) {
  const projection = createResumeSnapshots(backend);
  const session = createSession(projection.storage);
  const lane = await session.commit((tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }), context);
  return { ...projection, session, lane, backend };
}

describe('write-maintained resume snapshots', () => {
  it('does not add ACP context snapshots to token budgets across a tool handoff', async () => {
    const { snapshots, session, lane } = await setup();
    const message = { ...assistant(), provider: 'antigravity-bridge' };
    try {
      for (const [stopReason, usage, totalTokens] of [
        ['toolUse', { ...message.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1200 }, 0],
        ['stop', { ...message.usage, totalTokens: 1500 }, 20],
      ] as const) {
        await session.commit(
          (tx) => tx.appendEntry(lane.id, { kind: 'pi.assistant', model: [{ ...message, stopReason, usage }] }),
          context,
        );
        expect(await snapshots.tokens(lane.id, [], context)).toEqual({ available: true, totalTokens });
        expect((await snapshots.statistics(lane.id, context))?.contextTokens).toBe(usage.totalTokens);
      }
    } finally {
      await session.close(context);
    }
  });
  it('projects measured bridge occupancy and validates the unmeasured fallback', async () => {
    const { snapshots, session, lane } = await setup();
    const message = assistant();
    const empty = { ...message.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
    try {
      for (const [provider, stopReason, usage, contextTokens] of [
        ['antigravity-bridge', 'toolUse', { ...empty, totalTokens: 120_000 }, 120_000],
        ['antigravity-bridge', 'stop', { ...empty, input: 300_000, totalTokens: 130_000 }, 130_000],
        ['antigravity-bridge', 'stop', empty, null],
        ['antigravity-bridge', 'stop', { ...empty, input: -1 }, null],
        ['antigravity-bridge', 'stop', { ...message.usage, totalTokens: 0 }, 15],
        ['test', 'stop', message.usage, 15],
        ['test', 'stop', empty, 0],
      ] as const) {
        await session.commit(
          (tx) =>
            tx.appendEntry(lane.id, { kind: 'pi.assistant', model: [{ ...message, provider, stopReason, usage }] }),
          context,
        );
        expect(await snapshots.statistics(lane.id, context)).toMatchObject({ contextTokens });
      }
    } finally {
      await session.close(context);
    }
  });
  it('maintains measured assistant and selected custom usage without charging unrelated auxiliary entries twice', async () => {
    const { snapshots, session, lane, backend } = await setup();
    try {
      let cutoff!: EntryId;
      await session.commit(async (tx) => {
        await tx.appendEntry(lane.id, { kind: 'pi.assistant', model: [assistant()] });
        cutoff = (await tx.appendEntry(lane.id, { kind: 'goal-check', data: { usage: { totalTokens: 5 } } })).id;
        await tx.appendEntry(lane.id, { kind: 'po.usage', data: { usage: { totalTokens: 999 } } });
        await tx.appendEntry(lane.id, { kind: 'goal-check', data: { discarded: true, usage: { totalTokens: 3 } } });
      }, context);
      const scan = vi.spyOn(backend, 'scanEntries');
      expect(await snapshots.tokens(lane.id, [], context)).toEqual({ available: true, totalTokens: 20 });
      expect(await snapshots.tokens(lane.id, ['goal-check', 'goal-check'], context)).toEqual({
        available: true,
        totalTokens: 28,
      });
      expect(scan).not.toHaveBeenCalled();
      scan.mockRestore();
      const fork = await session.commit(
        (tx) => tx.forkConversation(lane.id, cutoff, { ownership: { kind: 'ownerless' } }),
        context,
      );
      expect(await snapshots.tokens(fork.id, ['goal-check'], context)).toEqual({ available: true, totalTokens: 25 });
      await session.commit((tx) => tx.appendEntry(lane.id, { kind: 'goal-check', data: { discarded: true } }), context);
      expect(await snapshots.tokens(lane.id, ['goal-check'], context)).toEqual({ available: false });
      expect(await snapshots.tokens(lane.id, [], context)).toEqual({ available: true, totalTokens: 20 });
      await session.commit(
        (tx) =>
          tx.appendEntry(lane.id, {
            kind: 'po.entry',
            data: { type: 'message', message: { role: 'assistant', content: [] } },
          }),
        context,
      );
      expect(await snapshots.tokens(lane.id, [], context)).toEqual({ available: false });
    } finally {
      await session.close(context);
    }
  });

  it('saturates measured tokens and accepts only complete fallback components', async () => {
    const { snapshots, session, lane } = await setup();
    try {
      await session.commit(async (tx) => {
        await tx.appendEntry(lane.id, {
          kind: 'goal-check',
          data: { usage: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5 } },
        });
        await tx.appendEntry(lane.id, { kind: 'pi.assistant', model: [assistant()] });
      }, context);
      expect(await snapshots.tokens(lane.id, ['goal-check'], context)).toEqual({ available: true, totalTokens: 34 });
      await session.commit(
        (tx) =>
          tx.appendEntry(lane.id, { kind: 'goal-check', data: { usage: { totalTokens: Number.MAX_SAFE_INTEGER } } }),
        context,
      );
      expect(await snapshots.tokens(lane.id, ['goal-check'], context)).toEqual({
        available: true,
        totalTokens: Number.MAX_SAFE_INTEGER,
      });
      await session.commit(
        (tx) => tx.appendEntry(lane.id, { kind: 'partial', data: { usage: { input: 1, output: 2 } } }),
        context,
      );
      expect(await snapshots.tokens(lane.id, ['partial'], context)).toEqual({ available: false });
    } finally {
      await session.close(context);
    }
  });

  it('keeps malformed application payloads durable and marks their measurements unavailable', async () => {
    const { snapshots, session, lane, backend } = await setup();
    try {
      const first = await session.commit((tx) => tx.appendEntry(lane.id, custom(1)), context);
      await session.commit(async (tx) => {
        await tx.appendEntry(lane.id, { kind: 'po.entry', data: { type: 'message' } });
        await tx.appendEntry(lane.id, { kind: 'po.entry', data: { type: 'message', message: { role: 'assistant' } } });
        await tx.appendEntry(lane.id, { kind: 'po.entry', data: { type: 'custom' } });
      }, context);
      expect((await backend.scanEntries({ conversationId: lane.id }, 10, undefined, context)).items).toHaveLength(4);
      expect(await snapshots.statistics(lane.id, context)).toMatchObject({ complete: false, contextTokens: null });
      const fork = await session.commit(
        (tx) => tx.forkConversation(lane.id, first.id, { ownership: { kind: 'ownerless' } }),
        context,
      );
      expect(await snapshots.statistics(fork.id, context)).toMatchObject({ complete: true });
      await session.commit((tx) => tx.appendEntry(lane.id, custom(2)), context);
    } finally {
      await session.close(context);
    }
  });

  it.each([
    ['plain custom', { type: 'custom', customType: 'feature' }],
    ['custom-role message', { type: 'message', message: { role: 'custom', customType: 'feature', content: 'note' } }],
  ])('pins the first representable %s entry', async (_name, data) => {
    const { snapshots, session, lane } = await setup();
    try {
      const entry = await session.commit((tx) => tx.appendEntry(lane.id, { kind: 'po.entry', data }), context);
      expect(await snapshots.statistics(lane.id, context)).toMatchObject({
        complete: true,
        firstPiEntry: { id: String(entry.id), seq: entry.id },
      });
    } finally {
      await session.close(context);
    }
  });

  it('skips unrepresentable or malformed candidates and pins the qualifying composite projection', async () => {
    const { snapshots, session, lane, backend } = await setup();
    try {
      await session.commit(async (tx) => {
        await tx.appendEntry(lane.id, { kind: 'po.entry', data: { type: 'branch_summary', summary: 'no origin' } });
        await tx.appendEntry(lane.id, {
          kind: 'po.entry',
          data: { type: 'compaction', summary: 'no boundary', retainedTail: [{}] },
        });
      }, context);
      expect(await snapshots.statistics(lane.id, context)).toMatchObject({ complete: true, firstPiEntry: null });

      const composite = await session.commit(async (tx) => {
        await tx.appendEntry(lane.id, {
          kind: 'po.entry',
          data: { type: 'custom', customType: 'feature', timestamp: 9e15 },
        });
        return tx.appendEntry(lane.id, {
          kind: 'pi.assistant',
          model: [null as unknown as AssistantMessage, assistant()],
        });
      }, context);
      expect((await backend.scanEntries({ conversationId: lane.id }, 10, undefined, context)).items).toHaveLength(4);
      expect(await snapshots.statistics(lane.id, context)).toMatchObject({
        complete: false,
        firstPiEntry: { id: `${composite.id}:1`, seq: composite.id },
      });
    } finally {
      await session.close(context);
    }
  });

  it('never returns a fallback rejected by a replacement schema, even after repeated disposal', async () => {
    const { snapshots, session, lane } = await setup();
    const numbers = snapshots.registerValidator('feature', 'numbers/v1', valid);
    try {
      await session.commit((tx) => tx.appendEntry(lane.id, custom(1)), context);
      await session.commit((tx) => tx.appendEntry(lane.id, custom(false)), context);
      numbers();
      const strings = snapshots.registerValidator('feature', 'strings/v1', (data) => typeof data === 'string');
      numbers();
      expect(await snapshots.custom(lane.id, 'feature', context)).toEqual({ available: false });
      expect(() => snapshots.registerValidator('feature', 'numbers/v1', valid)).toThrow('Conflicting');
      await session.commit((tx) => tx.appendEntry(lane.id, custom('accepted')), context);
      await session.commit((tx) => tx.appendEntry(lane.id, custom(false)), context);
      expect(await snapshots.custom(lane.id, 'feature', context)).toMatchObject({ entry: { data: 'accepted' } });
      strings();
    } finally {
      numbers();
      await session.close(context);
    }
  });

  it('keeps pure write policies while a feature is inactive and treats throwing predicates as rejection', async () => {
    const { snapshots, session, lane } = await setup();
    const predicate = (data: unknown) => {
      if (data === false) throw new Error('invalid');
      return valid(data);
    };
    const stop = snapshots.registerValidator('feature', 'numbers/v1', predicate);
    try {
      await session.commit((tx) => tx.appendEntry(lane.id, custom(1)), context);
      stop();
      await session.commit((tx) => tx.appendEntry(lane.id, custom(false)), context);
      const again = snapshots.registerValidator('feature', 'numbers/v1', predicate);
      expect(await snapshots.custom(lane.id, 'feature', context)).toMatchObject({
        available: true,
        entry: { data: 1 },
      });
      again();
    } finally {
      stop();
      await session.close(context);
    }
  });

  it('projects raw SDK writes and reads counters and arbitrary custom pins without scanning entries', async () => {
    const { snapshots, session, lane, backend } = await setup();
    const stop = snapshots.registerValidator('feature', 'numbers/v1', valid);
    try {
      await session.commit(async (tx) => {
        await tx.appendEntry(lane.id, { kind: 'pi.user', model: [{ role: 'user', content: 'hi', timestamp: 1 }] });
        await tx.appendEntry(lane.id, { kind: 'pi.assistant', model: [assistant(['same', 'same', '__proto__'])] });
        await tx.appendEntry(lane.id, custom(1));
        await tx.appendEntry(lane.id, custom('invalid'));
        await tx.appendEntry(lane.id, custom(7, '__proto__'));
      }, context);
      const scan = vi.spyOn(backend, 'scanEntries');
      expect(await snapshots.statistics(lane.id, context)).toMatchObject({
        complete: true,
        messageCount: 2,
        userMessages: 1,
        assistantMessages: 1,
        toolCalls: 3,
        distinctToolCalls: 2,
        contextTokens: 15,
      });
      expect(await snapshots.custom(lane.id, 'feature', context)).toMatchObject({
        available: true,
        entry: { data: 1 },
      });
      expect((await snapshots.customEntries(lane.id, context)).map((entry) => [entry.customType, entry.data])).toEqual([
        ['feature', 'invalid'],
        ['__proto__', 7],
      ]);
      expect(scan).not.toHaveBeenCalled();
      scan.mockRestore();
      await session.commit((tx) => tx.appendEntry(lane.id, custom(null)), context);
      expect(await snapshots.custom(lane.id, 'feature', context)).toMatchObject({
        available: true,
        entry: { data: null },
      });
    } finally {
      stop();
      await session.close(context);
    }
  });

  it('forks at the exact entry within a multi-entry commit, without leaking later counters, pins, or resets', async () => {
    const { snapshots, session, lane } = await setup();
    const stop = snapshots.registerValidator('feature', 'numbers/v1', valid);
    try {
      await session.commit((tx) => tx.appendEntry(lane.id, custom(1)), context);
      let cutoff!: EntryId;
      await session.commit(async (tx) => {
        cutoff = (await tx.appendEntry(lane.id, { kind: 'pi.assistant', model: [assistant(['kept'])] })).id;
        await tx.appendEntry(lane.id, custom(null));
        await tx.appendEntry(lane.id, { kind: 'pi.assistant', model: [assistant(['discarded'])] });
        await tx.appendEntry(lane.id, custom(8, 'future-only'));
        await tx.appendEntry(lane.id, {
          kind: 'pi.compaction',
          head: 'self',
          model: [{ role: 'user', content: 'summary', timestamp: 1 }],
        });
      }, context);
      const fork = await session.commit(
        (tx) => tx.forkConversation(lane.id, cutoff, { ownership: { kind: 'ownerless' } }),
        context,
      );
      expect(await snapshots.statistics(fork.id, context)).toMatchObject({
        complete: true,
        messageCount: 1,
        toolCalls: 1,
        distinctToolCalls: 1,
        latestEntryId: cutoff,
        hasContextBoundary: false,
      });
      expect(await snapshots.statistics(lane.id, context)).toMatchObject({ hasContextBoundary: true });
      expect((await snapshots.statistics(fork.id, context))?.firstPiEntry).toEqual(
        (await snapshots.statistics(lane.id, context))?.firstPiEntry,
      );
      expect(await snapshots.custom(fork.id, 'feature', context)).toMatchObject({ entry: { data: 1 } });
      expect(await snapshots.custom(fork.id, 'future-only', context)).toEqual({ available: true });
      await session.commit(
        (tx) => tx.appendEntry(fork.id, { kind: 'pi.assistant', model: [assistant(['discarded'])] }),
        context,
      );
      expect(await snapshots.statistics(fork.id, context)).toMatchObject({ messageCount: 2, distinctToolCalls: 2 });
      expect(await snapshots.custom(lane.id, 'feature', context)).toMatchObject({ entry: { data: null } });
      const rewind = await session.commit(
        (tx) => tx.forkConversation(fork.id, cutoff, { ownership: { kind: 'ownerless' } }),
        context,
      );
      expect(await snapshots.statistics(rewind.id, context)).toMatchObject({ messageCount: 1, distinctToolCalls: 1 });
    } finally {
      stop();
      await session.close(context);
    }
  });

  it('keeps legacy coverage unavailable, without backfilling even after later writes', async () => {
    const backend = new MemoryStorage();
    const legacy = createSession(backend);
    const lane = await legacy.commit((tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }), context);
    await legacy.commit(async (tx) => {
      await tx.appendEntry(lane.id, custom(1));
      await tx.appendEntry(lane.id, { kind: 'pi.assistant', model: [assistant(['old'])] });
    }, context);
    const { storage, snapshots } = createResumeSnapshots(backend);
    const session = createSession(storage);
    try {
      const scan = vi.spyOn(backend, 'scanEntries');
      expect(await snapshots.statistics(lane.id, context)).toBeUndefined();
      expect(await snapshots.custom(lane.id, 'feature', context)).toEqual({ available: false });
      expect(scan).not.toHaveBeenCalled();
      scan.mockRestore();
      await session.commit(
        (tx) => tx.appendEntry(lane.id, { kind: 'pi.assistant', model: [assistant(['new'])] }),
        context,
      );
      expect(await snapshots.statistics(lane.id, context)).toMatchObject({ complete: false, messageCount: 1 });
      expect(await snapshots.custom(lane.id, 'feature', context)).toEqual({ available: false });
      await session.commit((tx) => tx.appendEntry(lane.id, custom(null)), context);
      expect(await snapshots.custom(lane.id, 'feature', context)).toMatchObject({
        available: true,
        entry: { data: null },
      });
    } finally {
      await session.close(context);
    }
  });

  it('does not publish projections when an atomic storage commit fails', async () => {
    const backend = new MemoryStorage();
    const close = vi.spyOn(backend, 'close').mockResolvedValue();
    const { snapshots, session, lane } = await setup(backend);
    const commit = vi.spyOn(backend, 'commit').mockRejectedValueOnce(new Error('disk failure'));
    await expect(session.commit((tx) => tx.appendEntry(lane.id, custom(1)), context)).rejects.toThrow('disk failure');
    await session.closed;
    expect(commit.mock.calls[0]![0].flat().map((write) => write.type)).toContain('document.create');
    expect(await snapshots.custom(lane.id, 'feature', context)).toEqual({ available: true });
    expect(await snapshots.statistics(lane.id, context)).toMatchObject({ complete: true, latestEntryId: null });
    expect((await backend.scanEntries({ conversationId: lane.id }, 1, undefined, context)).items).toEqual([]);
    close.mockRestore();
    await backend.close(context);
  });

  it('survives SQLite reopen and checkpoints delta chains without changing earlier fork snapshots', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-resume-snapshots-'));
    const file = path.join(directory, 'session.sqlite');
    let session: ReturnType<typeof createSession> | undefined;
    try {
      const first = await setup(await SqliteStorage.open(await openNodeSqliteDatabase(file)));
      session = first.session;
      first.snapshots.registerValidator('feature', 'numbers/v1', valid);
      let cutoff!: EntryId;
      for (let index = 0; index < 105; index++) {
        const entry = await session.commit((tx) => tx.appendEntry(first.lane.id, custom(index)), context);
        if (index === 2) cutoff = entry.id;
      }
      await session.commit((tx) => tx.appendEntry(first.lane.id, custom(false)), context);
      await session.close(context);
      session = undefined;
      const reopened = createResumeSnapshots(await SqliteStorage.open(await openNodeSqliteDatabase(file)));
      session = createSession(reopened.storage);
      const scan = vi.spyOn(reopened.storage, 'scanEntries');
      expect(await reopened.snapshots.custom(first.lane.id, 'feature', context)).toMatchObject({
        entry: { data: false },
      });
      const numbers = reopened.snapshots.registerValidator('feature', 'numbers/v1', valid);
      expect(await reopened.snapshots.custom(first.lane.id, 'feature', context)).toMatchObject({
        entry: { data: 104 },
      });
      numbers();
      const strings = reopened.snapshots.registerValidator('feature', 'strings/v1', (data) => typeof data === 'string');
      expect(await reopened.snapshots.custom(first.lane.id, 'feature', context)).toEqual({ available: false });
      strings();
      expect(scan).not.toHaveBeenCalled();
      const fork = await session.commit(
        (tx) => tx.forkConversation(first.lane.id, cutoff, { ownership: { kind: 'ownerless' } }),
        context,
      );
      reopened.snapshots.registerValidator('feature', 'numbers/v1', valid);
      expect(await reopened.snapshots.custom(fork.id, 'feature', context)).toMatchObject({ entry: { data: 2 } });
    } finally {
      await session?.close(context);
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
