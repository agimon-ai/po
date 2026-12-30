import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { CanvasFileError } from '../../src/dataTypes/CanvasFileError';
import { createCanvasOperations } from '../../src/services/canvasService';
import type { CanvasBoardSummary, CanvasChange } from '../../src/services/canvasService/type';
import { createCanvasSettleHook } from '../../src/services/canvasSettleHook';
import { CANVAS_ASKED_MESSAGE_TYPE, type CanvasSettleSource } from '../../src/services/canvasSettleHook/type';
import { canvasFixture } from '../helpers/canvasFixture';

type Status = 'open' | 'asked' | 'replied' | 'resolved';

interface BoardState {
  statuses: Status[];
  revision?: string;
}

function makeDocument(statuses: Status[]) {
  return {
    version: 1 as const,
    nodes: [],
    edges: [],
    comments: statuses.map((status, index) => ({
      id: `c${index}`,
      anchor: { kind: 'point' as const, x: 0, y: 0 },
      status,
      messages: [{ author: 'person' as const, body: 'why?', createdAt: '2025-01-01T00:00:00Z' }],
    })),
  };
}

function source(boards: Map<string, Status[]>) {
  let listener: ((change: CanvasChange) => void) | undefined;
  const read = vi.fn(async (boardPath: string) => {
    const statuses = boards.get(boardPath);
    if (statuses === undefined) throw new CanvasFileError({ message: 'The canvas file does not exist.', status: 404 });
    return {
      path: boardPath,
      kind: 'workspace',
      sha256: 'x',
      writable: true,
      document: makeDocument(statuses),
    };
  });
  const service = {
    subscribe: vi.fn((next: (change: CanvasChange) => void) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    }),
    read,
  };
  return {
    service: service as unknown as CanvasSettleSource,
    read,
    save: (boardPath: string) => listener?.({ path: boardPath, sha256: 'x' }),
  };
}

function revisionSource(boards: Map<string, BoardState>) {
  let changeListener: ((change: CanvasChange) => void) | undefined;
  let summaryListener: ((summary: CanvasBoardSummary) => void) | undefined;
  const readRevision = vi.fn(async (boardPath: string): Promise<string | undefined> => {
    const state = boards.get(boardPath);
    if (state === undefined) throw new CanvasFileError({ message: 'The canvas file does not exist.', status: 404 });
    return state.revision;
  });
  const read = vi.fn(async (boardPath: string) => {
    const state = boards.get(boardPath);
    if (state === undefined) throw new CanvasFileError({ message: 'The canvas file does not exist.', status: 404 });
    return {
      path: boardPath,
      kind: 'workspace',
      sha256: `sha-${state.revision ?? 'none'}`,
      writable: true,
      document: makeDocument(state.statuses),
    };
  });
  const subscribe = vi.fn((next: (change: CanvasChange) => void) => {
    changeListener = next;
    return () => {
      changeListener = undefined;
    };
  });
  const subscribeSummary = vi.fn((next: (summary: CanvasBoardSummary) => void) => {
    summaryListener = next;
    return () => {
      summaryListener = undefined;
    };
  });
  const service = { subscribe, subscribeSummary, readRevision, read };
  return {
    service: service as unknown as CanvasSettleSource,
    read,
    readRevision,
    isSubscribed: () => changeListener !== undefined || summaryListener !== undefined,
    save(boardPath: string, statuses: Status[], revision?: string) {
      const sha256 = `sha-${revision ?? 'none'}`;
      boards.set(boardPath, { statuses, ...(revision === undefined ? {} : { revision }) });
      const askedCommentIds = statuses
        .map((status, index) => (status === 'asked' ? `c${index}` : undefined))
        .filter((id): id is string => id !== undefined);
      summaryListener?.({
        path: boardPath,
        sha256,
        ...(revision === undefined ? {} : { revision }),
        askedCommentIds,
      });
      changeListener?.({ path: boardPath, sha256 });
    },
  };
}

function makeContext() {
  const admit = vi.fn(async () => undefined);
  const context = { session: { admitMessage: admit } } as unknown as PoHeadlessExecutionContext;
  return { admit, context };
}

describe('infinite canvas settle hook', () => {
  it('warns once per set of asked threads on boards saved this session', async () => {
    const boards = new Map<string, Status[]>([
      ['a.canvas.json', ['asked', 'replied']],
      ['b.canvas.json', ['asked']],
    ]);
    const { service, save } = source(boards);
    const settle = createCanvasSettleHook(service);
    const { admit, context } = makeContext();
    await settle.hook.handle({}, context);
    expect(admit).not.toHaveBeenCalled();
    save('a.canvas.json');
    await settle.hook.handle({}, context);
    await settle.hook.handle({}, context);
    expect(admit).toHaveBeenCalledTimes(1);
    const [message, delivery] = admit.mock.calls[0] as unknown as [{ type: string; text: string }, string];
    expect(message.type).toBe(CANVAS_ASKED_MESSAGE_TYPE);
    expect(message.text).toContain('a.canvas.json: 1 unanswered (c0)');
    expect(message.text).not.toContain('b.canvas.json');
    expect(delivery).toBe('followUp');
    boards.set('a.canvas.json', ['replied']);
    await settle.hook.handle({}, context);
    expect(admit).toHaveBeenCalledTimes(1);
    boards.delete('a.canvas.json');
    expect(await settle.askedBoards()).toEqual([]);
    settle.dispose();
    save('b.canvas.json');
    expect(await settle.askedBoards()).toEqual([]);
  });

  it('skips full reads for 20 unchanged boards across 50 unrelated settles', async () => {
    const boards = new Map<string, BoardState>();
    const { service, read, readRevision, save, isSubscribed } = revisionSource(boards);
    const settle = createCanvasSettleHook(service);
    const { admit, context } = makeContext();
    for (let index = 0; index < 20; index += 1) {
      save(`board-${index}.canvas.json`, index === 0 ? ['asked'] : ['replied'], `rev-${index}-1`);
    }
    for (let turn = 0; turn < 50; turn += 1) {
      await settle.hook.handle({}, context);
    }
    expect(read).toHaveBeenCalledTimes(0);
    expect(readRevision).toHaveBeenCalledTimes(20 * 50);
    expect(admit).toHaveBeenCalledTimes(1);
    settle.dispose();
    expect(isSubscribed()).toBe(false);
  });

  it('falls back to read when revision changes or metadata is untrustworthy', async () => {
    const boards = new Map<string, BoardState>();
    const { service, read, save } = revisionSource(boards);
    const settle = createCanvasSettleHook(service);
    const { admit, context } = makeContext();
    save('a.canvas.json', ['replied'], 'rev-1');
    await settle.hook.handle({}, context);
    expect(read).toHaveBeenCalledTimes(0);
    expect(admit).toHaveBeenCalledTimes(0);

    // External edit adds an asked comment and bumps the revision.
    boards.set('a.canvas.json', { statuses: ['replied', 'asked'], revision: 'rev-2' });
    await settle.hook.handle({}, context);
    expect(read).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledTimes(1);
    const [message] = admit.mock.calls[0] as unknown as [{ text: string }];
    expect(message.text).toContain('a.canvas.json: 1 unanswered (c1)');

    // Subsequent unrelated settle with matching rev-2 skips read again.
    await settle.hook.handle({}, context);
    expect(read).toHaveBeenCalledTimes(1);

    // Untrustworthy revision (undefined) forces a fallback read.
    boards.set('a.canvas.json', { statuses: ['asked', 'asked'], revision: undefined });
    expect(await settle.askedBoards()).toEqual([{ path: 'a.canvas.json', commentIds: ['c0', 'c1'] }]);
    expect(read).toHaveBeenCalledTimes(2);
    settle.dispose();
  });

  it('drops revoked and deleted paths, keeps transient errors and cancellations', async () => {
    const boards = new Map<string, BoardState>();
    const { service, readRevision, read, save } = revisionSource(boards);
    const settle = createCanvasSettleHook(service);
    const { admit, context } = makeContext();
    save('a.canvas.json', ['asked'], 'rev-1');
    await settle.hook.handle({}, context);
    expect(admit).toHaveBeenCalledTimes(1);

    // Transient error must not remove tracking or reset the warning deduplication key.
    readRevision.mockRejectedValueOnce(new CanvasFileError({ message: 'temporarily unavailable', status: 503 }));
    await settle.hook.handle({}, context);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(await settle.askedBoards()).toEqual([{ path: 'a.canvas.json', commentIds: ['c0'] }]);
    // Even after recovering, the same warned set does not re-warn.
    await settle.hook.handle({}, context);
    expect(admit).toHaveBeenCalledTimes(1);

    // Generic untyped error is also not treated as deletion.
    readRevision.mockRejectedValueOnce(new Error('temporary I/O glitch'));
    expect(await settle.askedBoards()).toEqual([]);
    expect(await settle.askedBoards()).toEqual([{ path: 'a.canvas.json', commentIds: ['c0'] }]);

    // Cancellation (both pre-aborted and mid-flight) must propagate without deleting tracking.
    const controller = new AbortController();
    controller.abort();
    await expect(settle.askedBoards(controller.signal)).rejects.toThrow();
    expect(await settle.askedBoards()).toEqual([{ path: 'a.canvas.json', commentIds: ['c0'] }]);

    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    readRevision.mockRejectedValueOnce(abortError);
    await expect(settle.askedBoards()).rejects.toThrow('aborted');
    expect(await settle.askedBoards()).toEqual([{ path: 'a.canvas.json', commentIds: ['c0'] }]);

    // Revoked path (403) removes tracking.
    readRevision.mockRejectedValueOnce(
      new CanvasFileError({ message: 'The canvas file cannot be accessed safely.', status: 403 }),
    );
    expect(await settle.askedBoards()).toEqual([]);
    expect(read).toHaveBeenCalledTimes(0);
    expect(await settle.askedBoards()).toEqual([]);
    expect(readRevision).toHaveBeenCalledTimes(10);
    settle.dispose();
  });

  it('detects external edits and skips repeated reads against a real workspace filesystem', async () => {
    const fixture = await canvasFixture();
    try {
      const operations = createCanvasOperations({
        invocation: {
          runExit: (effect: unknown) => Effect.runPromiseExit(effect as Effect.Effect<unknown>),
        } as never,
        logger: fixture.logger,
        files: fixture.files,
        author: () => undefined,
      });
      const readSpy = vi.spyOn(operations.service, 'read');
      const settle = createCanvasSettleHook({
        read: operations.service.read,
        subscribe: operations.service.subscribe,
        readRevision: operations.readRevision,
        subscribeSummary: operations.subscribeSummary,
      });
      const { admit, context } = makeContext();
      await operations.service.create('board.canvas.json', makeDocument(['replied']));
      await settle.hook.handle({}, context);
      await settle.hook.handle({}, context);
      expect(readSpy).toHaveBeenCalledTimes(0);
      expect(admit).toHaveBeenCalledTimes(0);

      // Write an external comment directly to disk with a newer mtime.
      const diskPath = path.join(fixture.workspace, 'board.canvas.json');
      await new Promise((resolve) => setTimeout(resolve, 20));
      await writeFile(diskPath, JSON.stringify(makeDocument(['asked']), null, 2));
      await settle.hook.handle({}, context);
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(admit).toHaveBeenCalledTimes(1);
      const [message] = admit.mock.calls[0] as unknown as [{ text: string }];
      expect(message.text).toContain('board.canvas.json: 1 unanswered (c0)');
      settle.dispose();
    } finally {
      await fixture.dispose();
    }
  });
});
