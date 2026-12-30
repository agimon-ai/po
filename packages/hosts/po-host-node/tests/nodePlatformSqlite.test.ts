import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createNodePlatform, openNodeSqliteDatabase } from '../src/services/nodePlatform';

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('../src/services/sqliteNode', async (original) => ({
  ...(await original<typeof import('../src/services/sqliteNode')>()),
  openNodeSqliteDatabase: open,
}));

afterEach(() => {
  open.mockReset();
  vi.useRealTimers();
});

describe('Node SQLite startup', () => {
  it('retries a busy WAL transition through the same opener the platform exposes', async () => {
    vi.useFakeTimers();
    const database = { close: vi.fn() };
    open.mockRejectedValueOnce(Object.assign(new Error('database is locked'), { errcode: 5 }));
    open.mockResolvedValue(database);
    const pending = createNodePlatform().sqlite.open('shared.sqlite', BACKGROUND_CONTEXT);
    await vi.advanceTimersByTimeAsync(10);
    await expect(pending).resolves.toBe(database);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1]?.[1]).toEqual({ busyTimeoutMs: 4990 });
  });

  it('does not retry another SQLite error', async () => {
    const error = Object.assign(new Error('not a database'), { errcode: 26 });
    open.mockRejectedValue(error);
    await expect(openNodeSqliteDatabase('invalid.sqlite')).rejects.toBe(error);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('bounds retries when the database stays busy', async () => {
    vi.useFakeTimers();
    const error = Object.assign(new Error('database is locked'), { errcode: 5 });
    open.mockRejectedValue(error);
    const rejected = expect(openNodeSqliteDatabase('busy.sqlite')).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
  });
});
