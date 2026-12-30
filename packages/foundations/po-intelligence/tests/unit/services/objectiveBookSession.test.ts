import type { PoPosition, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it, vi } from 'vitest';

import { createReceiptImport } from '../../../src/services/objectiveBook/receiptImport';
import { createSessionObjectiveBook } from '../../../src/services/objectiveBook/session';
import type { ObjectiveBook } from '../../../src/services/objectiveBook/type';
import type { ObjectiveReceipt } from '../../../src/services/objectives/type';

const position: PoPosition = {
  id: 'north',
  title: 'North lead',
  workspaceId: 'sales',
  role: 'lead',
  tenure: 1,
  tenureOpen: true,
  revision: 1,
};
const seats = (read: () => PoPosition | undefined) =>
  ({
    verifyCaller: () => {
      const found = read();
      return found ? { ok: true, position: found } : { ok: false, reason: 'not-assigned' };
    },
  }) as unknown as PoPositionsService;
const book = (over: Partial<ObjectiveBook> = {}) =>
  ({
    list: async ({ ownerType, ownerId }: { ownerType: string; ownerId: string }) => [
      { key: { ownerType, ownerId, objectiveId: 'calls' } },
    ],
    status: async (key: unknown) => ({ objective: { key } }),
    ...over,
  }) as unknown as ObjectiveBook;

describe("an assistant's view of the book", () => {
  it('says why it is unavailable instead of showing no objectives', async () => {
    const view = (options: Partial<Parameters<typeof createSessionObjectiveBook>[0]>) =>
      createSessionObjectiveBook({
        sessionId: 's',
        book: () => book(),
        positions: () => seats(() => position),
        ...options,
      }).own();
    expect(await view({ book: () => undefined })).toEqual({ available: false, reason: 'storage' });
    expect(await view({ positions: () => undefined })).toEqual({ available: false, reason: 'positions' });
    expect(await view({ positions: () => seats(() => undefined) })).toEqual({
      available: false,
      reason: 'no-position',
    });
  });

  it('shows its own position, and the workspace only to its lead', async () => {
    const keys = async (role: PoPosition['role']) => {
      const own = await createSessionObjectiveBook({
        sessionId: 's',
        book: () => book(),
        positions: () => seats(() => ({ ...position, role })),
      }).own();
      return own.available ? own.objectives.map(({ objective }) => objective.key.ownerType) : [];
    };
    expect(await keys('lead')).toEqual(['position', 'workspace']);
    expect(await keys('member')).toEqual(['position']);
  });

  it('shows nothing when the seat changes hands while it reads', async () => {
    let current = position;
    const own = await createSessionObjectiveBook({
      sessionId: 's',
      book: () =>
        book({
          status: (async () => {
            current = { ...position, tenure: 2 };
            return {};
          }) as unknown as ObjectiveBook['status'],
        }),
      positions: () => seats(() => current),
    }).own();
    expect(own).toEqual({ available: false, reason: 'no-position' });
  });

  it('refuses a claim without storage, and imports nothing without a position', async () => {
    const view = createSessionObjectiveBook({
      sessionId: 's',
      book: () => undefined,
      positions: () => seats(() => undefined),
    });
    expect(() => view.confirm('x')).toThrow('Nothing was saved.');
    expect(await view.importReceipts([], [{} as ObjectiveReceipt])).toBeUndefined();
  });
});

describe("an assistant's decisions", () => {
  const item = (positionId: string, tenure: number) => ({
    author: { positionId: 'south', tenure: 1 },
    asked: { positionId, tenure },
  });

  it('shows only what waits for its current tenure, and only decisions it is part of', async () => {
    const read = vi.fn(async (id: string) => (id === 'mine' ? item('north', 1) : item('east', 1)));
    const view = createSessionObjectiveBook({
      sessionId: 's',
      book: () => book({ decisions: { waitingFor: async () => [item('north', 1), item('north', 2)], read } as never }),
      positions: () => seats(() => position),
    });
    expect(await view.waiting()).toEqual([item('north', 1)]);
    expect(await view.decision('mine')).toEqual(item('north', 1));
    expect(await view.decision('theirs')).toBeUndefined();
  });

  it('shows nothing to someone without the seat, or who lost it during the read', async () => {
    let current: PoPosition | undefined = position;
    const view = createSessionObjectiveBook({
      sessionId: 's',
      book: () =>
        book({
          decisions: {
            waitingFor: async () => {
              current = undefined;
              return [item('north', 1)];
            },
          } as never,
        }),
      positions: () => seats(() => current),
    });
    await expect(view.waiting()).rejects.toMatchObject({ fault: 'not-allowed' });
    await expect(view.decision('mine')).rejects.toMatchObject({ fault: 'not-allowed' });
  });

  it('always acts as the main agent of its own session', async () => {
    const calls = { propose: vi.fn(), decide: vi.fn(), withdraw: vi.fn() };
    const view = createSessionObjectiveBook({
      sessionId: 's',
      book: () => book({ decisions: calls as never }),
      positions: () => seats(() => position),
    });
    await view.propose({} as never, 'x');
    await view.decide({} as never);
    await view.withdraw('d', 'x');
    for (const call of Object.values(calls)) expect(call.mock.calls[0]![0]).toEqual({ sessionId: 's', main: true });
  });
});

describe('receipt import', () => {
  const receipts = (...ids: string[]) => ids.map((receiptId) => ({ receiptId }) as ObjectiveReceipt);

  it('imports once per change, again for a new seat, and retries after a failure', async () => {
    let seat: string | undefined;
    let current = receipts('a');
    const importReceipts = vi.fn(async (_objectives: unknown, rows: readonly ObjectiveReceipt[]) => ({
      imported: rows.length,
      alreadyImported: 0,
      unmatched: [],
    }));
    const onError = vi.fn();
    const job = createReceiptImport(
      { importReceipts },
      { seat: () => seat, read: async () => ({ objectives: [], receipts: current }) },
      () => undefined,
      onError,
    );
    const settle = async () => {
      job.request();
      await job.idle();
    };
    await settle();
    expect(importReceipts).not.toHaveBeenCalled();
    seat = 'north:1';
    importReceipts.mockRejectedValueOnce(new Error('busy'));
    await settle();
    expect(onError).toHaveBeenCalledOnce();
    await settle();
    await settle();
    expect(importReceipts).toHaveBeenCalledTimes(2);
    current = receipts('b', 'a');
    await settle();
    seat = 'south:1';
    await settle();
    expect(importReceipts).toHaveBeenCalledTimes(4);
    job.dispose();
    seat = 'east:1';
    await settle();
    expect(importReceipts).toHaveBeenCalledTimes(4);
  });
});
