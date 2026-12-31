import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { expect, it } from 'vitest';

import { openIdentity, poAdapter } from '../src/exports';

it('adapter supports literal predicates, one-row mutation, counts, transaction-local nesting and rollback', async () => {
  const database = await openIdentity({ abiVersion: 1, open: (file) => openNodeSqliteDatabase(file) }, {}, ':memory:');
  const adapter = poAdapter(database)({});
  try {
    for (const [id, name] of [
      ['one', 'Ab%_'],
      ['two', 'Another'],
      ['three', 'lower'],
    ])
      await adapter.create({
        model: 'user',
        forceAllowId: true,
        data: {
          id,
          name,
          email: `${id}@example.com`,
          emailVerified: false,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
    expect(await adapter.count({ model: 'user', where: [{ field: 'name', operator: 'contains', value: '%_' }] })).toBe(
      1,
    );
    expect(
      await adapter.count({ model: 'user', where: [{ field: 'name', operator: 'starts_with', value: 'a' }] }),
    ).toBe(0);
    expect(
      await adapter.count({
        model: 'user',
        where: [{ field: 'name', operator: 'starts_with', mode: 'insensitive', value: 'a' }],
      }),
    ).toBe(2);
    expect(await adapter.count({ model: 'user', where: [{ field: 'id', operator: 'in', value: [] }] })).toBe(0);
    expect(await adapter.count({ model: 'user', where: [{ field: 'id', operator: 'not_in', value: [] }] })).toBe(3);
    await adapter.update({
      model: 'user',
      where: [{ field: 'name', operator: 'starts_with', value: 'A' }],
      update: { name: 'changed' },
    });
    expect(await adapter.count({ model: 'user', where: [{ field: 'name', value: 'changed' }] })).toBe(1);
    await expect(
      database.transaction(async (executor) => {
        const scoped = poAdapter(database, executor)({});
        await scoped.transaction(async (tx) => {
          await tx.deleteMany({ model: 'user', where: [] });
        });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await adapter.count({ model: 'user' })).toBe(3);
    await adapter.delete({ model: 'user', where: [] });
    expect(await adapter.count({ model: 'user' })).toBe(3);
    await adapter.delete({ model: 'user', where: [{ field: 'id', operator: 'in', value: ['one', 'two'] }] });
    expect(await adapter.deleteMany({ model: 'user', where: [] })).toBe(2);
    await expect(adapter.findOne({ model: 'user; DROP TABLE user', where: [] })).rejects.toThrow();
  } finally {
    await database.close();
  }
});

it('validates the Better Auth schema before acquiring a database', async () => {
  let opened = false;
  await expect(
    openIdentity(
      {
        abiVersion: 1,
        open: async () => {
          opened = true;
          throw new Error('Unexpected storage acquisition');
        },
      },
      { user: { modelName: 'invalid;name' } },
    ),
  ).rejects.toThrow('Invalid identifier');
  expect(opened).toBe(false);
});
