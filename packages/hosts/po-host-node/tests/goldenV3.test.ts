import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { afterEach, describe, expect, it } from 'vitest';

import { openReadOnlyDurableStorage, validateDurableSessionFile } from '../src/services/sqliteSessionStorage';
import dump from './fixtures/golden-v3/dump.json';

// Golden v3 database written by pi-durable 1.8.0 (see po-core tests/fixtures/golden-v3/generate.mts).
const FIXTURE = path.join(import.meta.dirname, 'fixtures/golden-v3/session.sqlite');
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function copyFixture(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'po-golden-v3-'));
  directories.push(directory);
  const file = path.join(directory, 'session.sqlite');
  await copyFile(FIXTURE, file);
  return file;
}

const sha256 = async (file: string) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');

describe('golden v3 SQLite fixture', () => {
  it('opens at schema 3 and reads every entry, head and sleeping task unchanged', async () => {
    const file = await copyFixture();
    const before = await sha256(file);
    expect(validateDurableSessionFile(file)).toBe(3);

    const storage = await openReadOnlyDurableStorage(file);
    try {
      const page = await storage.scanEntries(
        { conversationId: 1 as never, order: 'ascending' },
        100,
        undefined,
        BACKGROUND_CONTEXT,
      );
      expect(page.items).toEqual(dump.rows.entries.map((row) => JSON.parse(row.record)));

      const marker = await storage.findLatestHeadMarker(1 as never, undefined, BACKGROUND_CONTEXT);
      expect(marker).toMatchObject({ id: 11, head: dump.ids.both });
      const atCompaction = await storage.findLatestHeadMarker(
        1 as never,
        dump.ids.compaction as never,
        BACKGROUND_CONTEXT,
      );
      expect(atCompaction).toMatchObject({ id: 10, head: 10 });

      const task = await storage.task(dump.ids.task as never, BACKGROUND_CONTEXT);
      expect(task).toEqual(JSON.parse(dump.rows.tasks[0]?.record ?? 'null'));
      expect(task?.state).toMatchObject({ status: 'sleeping', until: 4_102_444_800_000 });
    } finally {
      await storage.close(BACKGROUND_CONTEXT);
    }
    expect(await sha256(file)).toBe(before);
  });
});
