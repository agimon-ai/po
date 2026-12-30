import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { SessionStorage } from '@agimon-ai/po-persist';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createNodeSessionStorage,
  DURABLE_BACKGROUND_CONTEXT,
  NodeSessionStorageLive,
  sqliteSessionFile,
} from '../src/exports';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('node session storage', () => {
  it('creates, reopens, lists and removes one session file', async () => {
    const sessionsRoot = await mkdtemp(path.join(tmpdir(), 'po-persist-'));
    roots.push(sessionsRoot);
    const store = createNodeSessionStorage({ sessionsRoot });
    const context = DURABLE_BACKGROUND_CONTEXT;

    const created = await store.open({ sessionId: 's1', existing: false }, context);
    await created.release(context);
    expect((await store.list(context)).map((entry) => entry.sessionId)).toEqual(['s1']);

    const reopened = await store.open({ sessionId: 's1', existing: true }, context);
    await reopened.release(context);
    await expect(store.open({ sessionId: 'missing', existing: true }, context)).rejects.toThrow('not found');

    expect(await store.remove?.('s1', context)).toBe('removed');
    expect(await store.list(context)).toEqual([]);
  });

  it('refuses a session id that could leave the sessions root', () => {
    expect(() => sqliteSessionFile('/tmp', '../escape')).toThrow('Invalid SQLite session id');
  });

  it('provides the node store as SessionStorage', async () => {
    const store = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return yield* SessionStorage;
        }),
        NodeSessionStorageLive({ sessionsRoot: tmpdir() }),
      ),
    );
    expect(store.abiVersion).toBe(1);
  });
});
