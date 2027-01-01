import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb, testNamespace } from '@agimon-ai/po-db/testing';
import { describe, expect, it, vi } from 'vitest';

import contributions, { models } from '../../generated/migrations';
import {
  bindHomeTabs,
  createHomeTabsService,
  MAX_TABS,
  MAX_WIDGETS,
  tabFingerprint,
} from '../../src/services/homeTabsService';

const text = { type: 'text', text: 'hi' } as const;
const database = vi.hoisted(() => ({ bind: undefined as ((connection: unknown) => () => void) | undefined }));
vi.mock('@agimon-ai/po-db', async (load) => ({
  ...(await load<object>()),
  usePoDb: (_: unknown, options: { onBind: (connection: unknown) => () => void }) => {
    database.bind = options.onBind;
    return () => undefined;
  },
}));

describe.each([
  ['sqlite', () => createTestPoDb(':memory:')],
  ['pglite', async () => createTestPoDb(await openPgliteConnection())],
] as const)('home tabs on %s', (_, open) => {
  async function using(
    run: (service: ReturnType<typeof createHomeTabsService>, db: Awaited<ReturnType<typeof open>>) => Promise<void>,
  ) {
    const db = await open();
    try {
      await run(
        createHomeTabsService(await testNamespace(db, contributions[0], models), () => 1_800_000_000_000),
        db,
      );
    } finally {
      await db.close();
    }
  }

  it(
    'keeps order, replaces widgets in place and outlives the session',
    () =>
      using(async (service, db) => {
        const changed = vi.fn();
        service.onChanged(changed);
        for (const id of ['launch', 'team', 'reading']) await service.addTab({ id, title: id });
        await service.updateTab({ tabId: 'reading', title: 'Books', position: 0 });
        await service.putWidget('s1', { tabId: 'launch', id: 'a', title: 'A', column: 'side', content: text });
        await service.putWidget('s1', { tabId: 'launch', id: 'b', title: 'B', content: text });
        await service.putWidget('s2', { tabId: 'launch', id: 'a', title: 'A2', content: text });
        await db.notifySessionRemoved('s1');
        const tabs = await service.list();
        expect(tabs.map(({ title }) => title)).toEqual(['Books', 'launch', 'team']);
        expect(tabs[1]!.widgets).toMatchObject([
          { id: 'a', title: 'A2', column: 'side', sessionId: 's2', updatedAt: 1_800_000_000_000 },
          { id: 'b', sessionId: 's1' },
        ]);
        expect(changed).toHaveBeenCalledTimes(7);
      }),
    30_000,
  );

  it(
    'protects Today and the tabs a person asked for',
    () =>
      using(async (service) => {
        await expect(service.addTab({ id: 'today', title: 'Mine' })).rejects.toThrow('built in');
        await expect(service.removeTab('today', 'x')).rejects.toThrow('built in');
        await service.addTab({ id: 'launch', title: 'Launch' });
        await service.addTab({ id: 'idea', title: 'Idea', requestedBy: 'assistant' });
        await service.removeTab('idea');
        await expect(service.removeTab('launch')).rejects.toThrow('must approve');
        const seen = tabFingerprint((await service.list())[0]!);
        await service.putWidget('s1', { tabId: 'launch', id: 'a', title: 'A', content: text });
        await expect(service.removeTab('launch', seen)).rejects.toThrow('changed after');
        const current = tabFingerprint((await service.list())[0]!);
        // Refreshed content alone keeps the approval valid.
        await service.putWidget('s1', { tabId: 'launch', id: 'a', title: 'A', content: { type: 'text', text: 'new' } });
        await service.removeTab('launch', current);
        expect(await service.list()).toEqual([]);
        await service.addTab({ id: 'launch', title: 'Launch' });
        expect((await service.list())[0]!.widgets).toEqual([]);
      }),
    30_000,
  );

  it(
    'bounds tabs and widgets',
    () =>
      using(async (service) => {
        for (let i = 0; i < MAX_TABS; i++) await service.addTab({ id: 't' + i, title: 'T' });
        await expect(service.addTab({ id: 'more', title: 'T' })).rejects.toThrow('at most');
        for (let i = 0; i < MAX_WIDGETS; i++)
          await service.putWidget('s1', { tabId: 't0', id: 'w' + i, title: 'W', content: text });
        await expect(service.putWidget('s1', { tabId: 't0', id: 'more', title: 'W', content: text })).rejects.toThrow(
          'at most',
        );
        await service.removeWidget({ tabId: 't0', id: 'w0' });
        await service.putWidget('s1', { tabId: 't0', id: 'more', title: 'W', content: text });
      }),
    30_000,
  );
});

it('tells clients to read again once the database is bound, and after each write', async () => {
  const db = await createTestPoDb(':memory:');
  try {
    const provided: ReturnType<typeof createHomeTabsService>[] = [];
    const release = vi.fn();
    const scope = {
      provide: (_: unknown, service: ReturnType<typeof createHomeTabsService>) => {
        provided.push(service);
        return release;
      },
    };
    const changed = vi.fn();
    bindHomeTabs(scope as never, () => undefined, changed);
    expect(changed).not.toHaveBeenCalled();
    const unbind = database.bind!(await testNamespace(db, contributions[0], models));
    expect(changed).toHaveBeenCalledTimes(1);
    await provided[0]!.addTab({ id: 'launch', title: 'Launch' });
    expect(changed).toHaveBeenCalledTimes(2);
    await expect(provided[0]!.addTab({ id: 'launch', title: 'Again' })).rejects.toThrow('already exists');
    expect(changed).toHaveBeenCalledTimes(2);
    unbind();
    expect(release).toHaveBeenCalledOnce();
  } finally {
    await db.close();
  }
});
