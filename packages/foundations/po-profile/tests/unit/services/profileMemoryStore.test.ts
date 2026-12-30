import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';

import contributions from '../../../generated/migrations';
const [migration] = contributions;
import { describe, expect, it } from 'vitest';

import { fixture } from './profileMemoryTestSupport';

describe('profileMemoryStore', () => {
  it('finds entries by full text and keeps profiles isolated, including case variants', async () => {
    // Arrange
    const { store } = await fixture();
    await store.write('Work', { title: 'Deploy', body: 'Ship through the blue pipeline' });
    await store.write('work', { title: 'Other', body: 'Ship through the red pipeline' });

    // Act
    const hits = await store.search('Work', 'pipeline');

    // Assert
    expect(hits.map((hit) => hit.title)).toEqual(['Deploy']);
    expect(await store.search('nobody', 'pipeline')).toEqual([]);
  });

  it('treats FTS operators in the query as literal words', async () => {
    // Arrange
    const { store } = await fixture();
    await store.write('p', { title: 'Notes', body: 'plain words only' });

    // Act / Assert
    for (const query of ['"', 'words*', 'NEAR(plain words)', 'plain OR nothing', '(', '---'])
      await expect(store.search('p', query)).resolves.toBeDefined();
    expect((await store.search('p', 'plain OR words')).length).toBe(0);
  });

  it('keeps the index in step with updates and deletes', async () => {
    // Arrange
    const { store } = await fixture();
    const entry = await store.write('p', { title: 'Old', body: 'alpha' });

    // Act
    const updated = await store.write('p', { id: entry.id, title: 'New', body: 'beta', expectedRevision: 1 });

    // Assert
    expect(updated.revision).toBe(2);
    expect(await store.search('p', 'alpha')).toEqual([]);
    expect(await store.search('p', 'beta')).toHaveLength(1);
    await store.forget('p', entry.id, 2);
    expect(await store.search('p', 'beta')).toEqual([]);
    expect(await store.read('p', entry.id)).toBeUndefined();
  });

  it('rejects stale revisions and unknown ids without changing anything', async () => {
    // Arrange
    const { store } = await fixture();
    const entry = await store.write('p', { title: 'T', body: 'b' });

    // Act / Assert
    await expect(store.write('p', { id: entry.id, title: 'T', body: 'c', expectedRevision: 9 })).rejects.toThrow(
      'changed',
    );
    await expect(store.forget('p', entry.id, 9)).rejects.toThrow('changed');
    await expect(store.forget('other', entry.id, 1)).rejects.toThrow('not found');
    expect((await store.read('p', entry.id))?.body).toBe('b');
  });

  it('enforces bounds', async () => {
    // Arrange
    const { store } = await fixture();

    // Act / Assert
    await expect(store.write('p', { title: ' ', body: 'x' })).rejects.toThrow('title');
    await expect(store.write('p', { title: 't', body: 'x'.repeat(16 * 1024 + 1) })).rejects.toThrow('body');
    await expect(store.search('p', 'x'.repeat(513))).rejects.toThrow('query');
  });

  it.each(['p', { scope: 'user', key: 'p' }] as const)(
    'pages newest first with an opaque cursor and caps excerpts for %j',
    async (selector) => {
      // Arrange
      const { store } = await fixture();
      for (let index = 0; index < 5; index++)
        await store.write(selector, { title: `T${index}`, body: 'b'.repeat(2000) });

      // Act
      const first = await store.list(selector, { limit: 2 });
      const second = await store.list(selector, { limit: 2, cursor: first.nextCursor });
      const third = await store.list(selector, { limit: 2, cursor: second.nextCursor });

      // Assert
      expect([...first.entries, ...second.entries, ...third.entries].map((entry) => entry.title)).toEqual([
        'T4',
        'T3',
        'T2',
        'T1',
        'T0',
      ]);
      expect(third.nextCursor).toBeUndefined();
      expect(first.entries[0]!.excerpt).toHaveLength(512);
      await expect(store.list(selector, { cursor: 'junk' })).rejects.toThrow('cursor');
    },
  );

  it('commits extraction once per cursor and replaces its own entry', async () => {
    // Arrange
    const { store } = await fixture();
    expect(await store.initSource('p', 's1', 'c0')).toBe(true);
    expect(await store.initSource('p', 's1', 'zzz')).toBe(false);

    // Act
    const first = await store.commitExtraction('p', {
      sourceKey: 's1',
      expectedEpoch: 0,
      expectedCursor: 'c0',
      nextCursor: 'c1',
      entry: { title: 'Session', body: 'first' },
    });
    const stale = await store.commitExtraction('p', {
      sourceKey: 's1',
      expectedEpoch: 0,
      expectedCursor: 'c0',
      nextCursor: 'c2',
      entry: { title: 'Session', body: 'stale' },
    });
    await store.commitExtraction('p', {
      sourceKey: 's1',
      expectedEpoch: 0,
      expectedCursor: 'c1',
      nextCursor: 'c2',
      entry: { title: 'Session', body: 'second' },
    });

    // Assert
    expect([first, stale]).toEqual([true, false]);
    const page = await store.list('p');
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ excerpt: 'second', origin: 'extracted', revision: 2 });
    expect((await store.readSource('p', 's1'))?.cursor).toBe('c2');
  });

  it('drops a commit that raced a forget and does not resurrect the entry', async () => {
    // Arrange
    const { store } = await fixture();
    await store.initSource('p', 's1', 'c0');
    await store.commitExtraction('p', {
      sourceKey: 's1',
      expectedEpoch: 0,
      expectedCursor: 'c0',
      nextCursor: 'c1',
      entry: { title: 'Session', body: 'kept' },
    });
    const epoch = await store.epoch('p');
    const [entry] = (await store.list('p')).entries;

    // Act
    await store.forget('p', entry!.id, entry!.revision);
    const raced = await store.commitExtraction('p', {
      sourceKey: 's1',
      expectedEpoch: epoch,
      expectedCursor: 'c1',
      nextCursor: 'c2',
      entry: { title: 'Session', body: 'again' },
    });

    // Assert
    expect(raced).toBe(false);
    expect(await store.epoch('p')).toBe(epoch + 1);
    expect((await store.readSource('p', 's1'))?.suppressed).toBe(true);
    expect((await store.list('p')).entries).toEqual([]);
  });

  it('suppresses extraction after a person edits an extracted entry', async () => {
    // Arrange
    const { store } = await fixture();
    await store.initSource('p', 's1', 'c0');
    await store.commitExtraction('p', {
      sourceKey: 's1',
      expectedEpoch: 0,
      expectedCursor: 'c0',
      nextCursor: 'c1',
      entry: { title: 'Session', body: 'auto' },
    });
    const [entry] = (await store.list('p')).entries;

    // Act
    const edited = await store.write('p', { id: entry!.id, title: 'Mine', body: 'curated' });
    const committed = await store.commitExtraction('p', {
      sourceKey: 's1',
      expectedEpoch: 0,
      expectedCursor: 'c1',
      nextCursor: 'c2',
      entry: { title: 'Session', body: 'overwrite' },
    });

    // Assert
    expect(edited.origin).toBe('manual');
    expect(committed).toBe(false);
    expect((await store.read('p', entry!.id))?.body).toBe('curated');
  });

  it('isolates every public entry operation for identical profile and user keys', async () => {
    // Arrange
    const { store } = await fixture();
    const user = { scope: 'user', key: 'same' } as const;
    const otherUser = { scope: 'user', key: 'Same' } as const;
    const profileEntry = await store.write('same', { title: 'Profile', body: 'sharedword persona' });
    const userEntry = await store.write(user, { title: 'User', body: 'sharedword human' });
    await store.write(otherUser, { title: 'Other', body: 'sharedword separate' });

    // Act / Assert
    expect((await store.search('same', 'sharedword')).map((hit) => hit.id)).toEqual([profileEntry.id]);
    expect((await store.search(user, 'sharedword')).map((hit) => hit.id)).toEqual([userEntry.id]);
    expect((await store.list(user)).entries.map((hit) => hit.id)).toEqual([userEntry.id]);
    expect((await store.list('same')).entries.map((hit) => hit.id)).toEqual([profileEntry.id]);
    expect(await store.read(user, profileEntry.id)).toBeUndefined();
    expect(await store.read('same', userEntry.id)).toBeUndefined();
    expect(await store.read(otherUser, userEntry.id)).toBeUndefined();
    await expect(store.write(user, { id: profileEntry.id, title: 'No', body: 'no' })).rejects.toThrow('not found');
    await expect(store.write('same', { id: userEntry.id, title: 'No', body: 'no' })).rejects.toThrow('not found');
    await expect(store.forget(user, profileEntry.id, 1)).rejects.toThrow('not found');
    await expect(store.forget('same', userEntry.id, 1)).rejects.toThrow('not found');
    await expect(store.write(user, { id: userEntry.id, title: 'No', body: 'no', expectedRevision: 9 })).rejects.toThrow(
      'changed',
    );
    await expect(store.forget(user, userEntry.id, 9)).rejects.toThrow('changed');
    const updated = await store.write(user, {
      id: userEntry.id,
      title: 'Edited',
      body: 'replacement',
      expectedRevision: 1,
    });
    expect(updated.revision).toBe(2);
    expect(await store.read(user, userEntry.id)).toEqual(updated);
    expect(await store.search(user, 'sharedword')).toEqual([]);
    expect(await store.search(user, 'replacement')).toHaveLength(1);
    await store.forget(user, userEntry.id, 2);
    expect(await store.read(user, userEntry.id)).toBeUndefined();
    expect(await store.search(user, 'replacement')).toEqual([]);
    expect((await store.list(user)).entries).toEqual([]);
    expect(await store.read('same', profileEntry.id)).toEqual(profileEntry);
    expect((await store.list(otherUser)).entries).toHaveLength(1);
  });

  it('keeps user forgetting and editing out of persona extraction state', async () => {
    // Arrange
    const { store, db } = await fixture();
    const user = { scope: 'user', key: 'p' } as const;
    await store.initSource('p', 's', 'c0');
    const commit = {
      sourceKey: 's',
      expectedEpoch: 0,
      expectedCursor: 'c0',
      nextCursor: 'c1',
      entry: { title: 'Persona', body: 'first' },
    };
    const entry = await store.write(user, { title: 'User', body: 'private' });
    // An imported user row may share a source key, but extraction must never adopt or update it.
    await db.run(
      `UPDATE ${migration.prefix}_memory_entries SET origin = 'extracted', source_key = 's' WHERE id = ?`,
      entry.id,
    );
    expect(await store.commitExtraction('p', commit)).toBe(true);
    const [persona] = (await store.list('p')).entries;
    expect(await store.read(user, entry.id)).toMatchObject({ body: 'private', revision: 1 });

    // Act
    await store.write(user, { id: entry.id, title: 'User edited', body: 'private' });
    await db.run(
      `UPDATE ${migration.prefix}_memory_entries SET origin = 'extracted', source_key = 's' WHERE id = ?`,
      entry.id,
    );
    await store.forget(user, entry.id, 2);

    // Assert
    expect(await store.epoch('p')).toBe(0);
    expect(await store.readSource('p', 's')).toMatchObject({ cursor: 'c1', suppressed: false });
    expect(
      await store.commitExtraction('p', {
        ...commit,
        expectedCursor: 'c1',
        nextCursor: 'c2',
        entry: { title: 'Persona', body: 'second' },
      }),
    ).toBe(true);
    expect(await store.read('p', persona!.id)).toMatchObject({ body: 'second', revision: 2, origin: 'extracted' });
    expect((await store.list(user)).entries).toEqual([]);
    await store.forget('p', persona!.id, 2);
    expect(await store.epoch('p')).toBe(1);
    expect((await store.readSource('p', 's'))?.suppressed).toBe(true);
  });
});

it('indexes PostgreSQL memory changes and keeps search scoped', async () => {
  const { store } = await fixture(await openPgliteConnection());
  const entry = await store.write('work', { title: 'Planning', body: 'blue pipeline' });
  expect(await store.search('work', 'blue')).toMatchObject([{ id: entry.id }]);
  expect(await store.search('home', 'blue')).toEqual([]);
  await store.write('work', { id: entry.id, title: 'Planning', body: 'green pipeline' });
  expect(await store.search('work', 'blue')).toEqual([]);
  expect(await store.search('work', 'green')).toMatchObject([{ id: entry.id }]);
  await store.forget('work', entry.id, 2);
  expect(await store.search('work', 'green')).toEqual([]);
}, 30000);
