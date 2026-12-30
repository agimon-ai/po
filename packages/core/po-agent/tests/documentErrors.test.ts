import { BACKGROUND_CONTEXT as ctx } from '@agimon-ai/po-contract/context';
import { describe, expect, it } from 'vitest';

import {
  DocumentMigrationError,
  MemoryStorage,
  NewerSchemaError,
  ReadOnlySession,
  chainDocMigrations,
  checkpointEvery,
  createReadOnlySession,
  createSession,
  defineDoc,
} from '../src/exports';

const v = (version: number, migrate?: (value: { n: number }, from: number) => { n: number }) =>
  defineDoc<{ n: number }>({
    kind: 'test.versioned',
    version,
    scope: 'session',
    initial: () => ({ n: 0 }),
    ...(migrate ? { migrate: migrate as never } : {}),
    checkpointWhen: () => false,
  });

async function seeded(version: number) {
  const storage = new MemoryStorage();
  const session = createSession(storage);
  await session.commit(async (tx) => {
    (await tx.doc(v(version))).n = 5;
  }, ctx);
  return storage;
}

describe('typed document errors', () => {
  it('refuses a downgrade with NewerSchemaError and stays healthy', async () => {
    const session = createSession(await seeded(3));
    const error = await session.commit((tx) => tx.doc(v(2)), ctx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NewerSchemaError);
    expect((error as NewerSchemaError)._tag).toBe('NewerSchemaError');
    expect((error as NewerSchemaError).version).toBe(3);
    const value = await session.commit(async (tx) => ({ ...(await tx.doc(v(3))) }), ctx);
    expect(value.n).toBe(5);
    await session.close(ctx);
  });

  it('refuses a missing migrate with DocumentMigrationError and stays healthy', async () => {
    const session = createSession(await seeded(1));
    const error = await session.commit((tx) => tx.doc(v(2)), ctx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DocumentMigrationError);
    expect(error).toMatchObject({ _tag: 'DocumentMigrationError', kind: 'test.versioned', version: 1 });
    const value = await session.commit(async (tx) => ({ ...(await tx.doc(v(1))) }), ctx);
    expect(value.n).toBe(5);
    await session.close(ctx);
  });

  it('keeps single-jump migrate working', async () => {
    const session = createSession(await seeded(1));
    const value = await session.commit(
      async (tx) => ({ ...(await tx.doc(v(3, (x: { n: number }) => ({ n: x.n * 10 })))) }),
      ctx,
    );
    expect(value.n).toBe(50);
    await session.close(ctx);
  });

  it('chainDocMigrations applies steps in order', async () => {
    const migrate = chainDocMigrations<{ n: number }>({
      2: (x) => ({ n: (x.n as number) + 1 }),
      3: (x) => ({ n: (x.n as number) * 2 }),
    });
    expect(migrate({ n: 1 }, 1)).toEqual({ n: 4 });
    expect(migrate({ n: 1 }, 2)).toEqual({ n: 2 });
    const session = createSession(await seeded(1));
    const value = await session.commit(async (tx) => ({ ...(await tx.doc(v(3, migrate))) }), ctx);
    expect(value.n).toBe(12);
    await session.close(ctx);
  });

  it('chainDocMigrations throws DocumentMigrationError for a gap', () => {
    const migrate = chainDocMigrations({ 3: (x) => x });
    expect(() => migrate({ n: 1 }, 1)).toThrow(DocumentMigrationError);
  });
});

describe('checkpointEvery', () => {
  it('checkpoints once n deltas follow the base', () => {
    const when = checkpointEvery(3);
    expect(when({}, [], { deltasSinceBase: 0 })).toBe(false);
    expect(when({}, [], { deltasSinceBase: 1 })).toBe(false);
    expect(when({}, [], { deltasSinceBase: 2 })).toBe(true);
    expect(() => checkpointEvery(0)).toThrow(RangeError);
  });
});

describe('createReadOnlySession', () => {
  it('reads stored documents and refuses writes', async () => {
    const session = createReadOnlySession(await seeded(1));
    const value = await session.commit(async (tx) => ({ ...(await tx.doc(v(1))) }), ctx);
    expect(value.n).toBe(5);
    const error = await session
      .commit(async (tx) => {
        (await tx.doc(v(1))).n = 6;
      }, ctx)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReadOnlySession);
    await session.close(ctx);
  });
});
