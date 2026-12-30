import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Path } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CHECKPOINT_MESSAGE_TYPE, CONTEXT_MESSAGE_TYPE, STATE_VERSION } from '../../../src/constants/autocompact';
import {
  extractCompactionNotes,
  listCompactionNotes,
  readCompactionNote,
  mirrorCompactionHistory,
  wantedHistory,
} from '../../../src/services/compactionHistory';
import type { CompactionPolicyEntry } from '../../../src/services/compactionPolicy';

const artifactPath = Effect.runSync(Effect.provide(Path.Path, Path.layer));

const checkpoint = (id: string, summary: string, pass = 1) => ({
  type: 'custom',
  id,
  timestamp: 1_000,
  customType: CHECKPOINT_MESSAGE_TYPE,
  data: { version: STATE_VERSION, cycle: 1, pass, requestId: id, summary },
});
const commit = (id: string, summary: string) => ({
  type: 'message',
  id,
  timestamp: 2_000,
  message: {
    role: 'custom',
    customType: CONTEXT_MESSAGE_TYPE,
    content: summary,
    details: {
      readFiles: [],
      modifiedFiles: [],
      retainedMessages: [],
      poAutocompact: {
        version: STATE_VERSION,
        cycle: 1,
        pass: 2,
        requestId: id,
        snapshotLeafId: 'c2',
        tokensBefore: 900,
      },
    },
    timestamp: 2_000,
  },
});
const native = (id: string, summary: string) => ({
  type: 'compaction',
  id,
  timestamp: 3_000,
  summary,
  tokensBefore: 0,
  retainedTail: [],
});
const entries = [
  checkpoint('c0', '  '),
  checkpoint('c1', 'first'),
  checkpoint('c2', 'second', 2),
  commit('k1', 'folded'),
  checkpoint('c3', 'next'),
  native(
    'n1',
    'The conversation history before this point was compacted into the following summary:\n\n<summary>\nnative body\n</summary>',
  ),
  checkpoint('c4', 'open'),
] as unknown as CompactionPolicyEntry[];

let root: string;
let fs: FileSystem;
beforeEach(async () => {
  root = path.join(await mkdtemp(path.join(os.tmpdir(), 'po-compaction-history-')), 'session');
  fs = createNodePlatform().env(root);
});
afterEach(async () => {
  await rm(path.dirname(root), { recursive: true, force: true });
});
const listing = async () =>
  (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort();

describe('compaction history', () => {
  it('numbers epochs along the branch and keeps the open epoch apart', () => {
    const files = wantedHistory(entries);
    expect(files.map((file) => file.path)).toEqual([
      'compaction/epoch-1/checkpoint-1.md',
      'compaction/epoch-1/checkpoint-2.md',
      'compaction/epoch-1/summary.md',
      'compaction/epoch-2/checkpoint-1.md',
      'compaction/epoch-2/summary.md',
      'compaction/in-epoch/checkpoint-1.md',
    ]);
    const text = (name: string) => files.find((file) => file.path === `compaction/${name}`)!.text;
    expect(text('epoch-1/summary.md')).toBe(
      '---\nformat: "po-compaction/1"\nkind: "summary"\nepoch: 1\nentryId: "k1"\nsource: "autocompact"\npass: 2\ntokensBefore: 900\ntimestamp: "1970-01-01T00:00:02.000Z"\n---\n\nfolded\n',
    );
    expect(text('epoch-1/checkpoint-2.md')).toContain('checkpoint: 2\nentryId: "c2"\nsource: "autocompact"\npass: 2\n');
    expect(text('epoch-2/summary.md')).toBe(
      '---\nformat: "po-compaction/1"\nkind: "summary"\nepoch: 2\nentryId: "n1"\nsource: "compact"\ntimestamp: "1970-01-01T00:00:03.000Z"\n---\n\nnative body\n',
    );
    expect(text('in-epoch/checkpoint-1.md')).toContain('epoch: 3\ncheckpoint: 1\nentryId: "c4"');
  });

  it('rewrites a rewound branch and prunes only files it owns', async () => {
    await mirrorCompactionHistory(artifactPath, root, entries, fs);
    await writeFile(path.join(root, 'compaction/notes.md'), 'person notes');
    await writeFile(path.join(root, 'compaction/epoch-2/checkpoint-9.md'), 'not ours');
    await mkdir(path.join(root, 'compaction/epoch-7'));

    await mirrorCompactionHistory(artifactPath, root, entries.slice(0, 5), fs);
    expect(await listing()).toEqual([
      'compaction/epoch-1/checkpoint-1.md',
      'compaction/epoch-1/checkpoint-2.md',
      'compaction/epoch-1/summary.md',
      'compaction/epoch-2/checkpoint-9.md',
      'compaction/in-epoch/checkpoint-1.md',
      'compaction/notes.md',
    ]);
    expect(await readFile(path.join(root, 'compaction/in-epoch/checkpoint-1.md'), 'utf8')).toContain(
      'epoch: 2\ncheckpoint: 1\nentryId: "c3"',
    );

    await mirrorCompactionHistory(artifactPath, root, entries.slice(0, 4), fs);
    // The emptied in-epoch folder goes; a folder this pass never emptied stays.
    expect((await readdir(path.join(root, 'compaction'))).sort()).toEqual([
      'epoch-1',
      'epoch-2',
      'epoch-7',
      'notes.md',
    ]);

    await mirrorCompactionHistory(artifactPath, root, [], fs);
    expect(await listing()).toEqual(['compaction/epoch-2/checkpoint-9.md', 'compaction/notes.md']);
    expect((await readdir(path.join(root, 'compaction'))).sort()).toEqual(['epoch-2', 'epoch-7', 'notes.md']);
  });
});

describe('canonical compaction notes', () => {
  it('projects in branch order and omits invalid legacy timestamps without changing the branch', () => {
    const branch = [0, -1, NaN, 1000].map((timestamp) => ({
      ...checkpoint(String(timestamp), 'body'),
      timestamp,
    })) as unknown as CompactionPolicyEntry[];
    expect(extractCompactionNotes(branch).map((note) => note.timestamp)).toEqual([
      undefined,
      undefined,
      undefined,
      '1970-01-01T00:00:01.000Z',
    ]);
    expect(wantedHistory(branch)[0].text).not.toContain('timestamp:');
    expect(branch[0].timestamp).toBe(0);
    expect(extractCompactionNotes(entries).map((note) => note.entryId)).toEqual(['c1', 'c2', 'k1', 'c3', 'n1', 'c4']);
  });
  it('pages metadata newest first and rejects stale branches, malformed cursors and filter changes', () => {
    const page = listCompactionNotes(entries, { limit: 2 });
    expect(page.items.map((note) => note.entryId)).toEqual(['c4', 'n1']);
    expect(page.items[0]).not.toHaveProperty('body');
    const cursor = page.nextCursor;
    const rest = listCompactionNotes(entries, { cursor });
    expect(rest.items.map((note) => note.entryId)).toEqual(['c3', 'k1', 'c2', 'c1']);
    expect(rest.nextCursor).toBeUndefined();
    expect(() => listCompactionNotes(entries.slice(0, -1), { cursor })).toThrow(/stale/);
    expect(() => listCompactionNotes(entries, { cursor, kind: 'checkpoint' })).toThrow(/stale/);
    expect(() => listCompactionNotes(entries, { cursor: 'bad' })).toThrow(/cursor/);
    expect(() => listCompactionNotes(entries, { limit: 101 })).toThrow(/limit/);
  });
  it('matches literal body text ignoring case within a kind', () => {
    const branch = [
      checkpoint('a', '[Foo]'),
      native('b', '[foo]'),
      native('c', 'foo'),
    ] as unknown as CompactionPolicyEntry[];
    expect(listCompactionNotes(branch, { query: '[FOO]', kind: 'summary' }).items.map((note) => note.entryId)).toEqual([
      'b',
    ]);
  });
  it('reads bounded canonical text even after mirror failure and rejects off-branch IDs', async () => {
    await writeFile(root, 'blocked');
    await expect(mirrorCompactionHistory(artifactPath, root, entries, fs)).rejects.toThrow();
    const first = readCompactionNote(entries, { entryId: 'n1', limit: 6 });
    expect(first).toMatchObject({ body: 'native', offset: 0, total: 11, nextOffset: 6, source: 'compact' });
    const last = readCompactionNote(entries, { entryId: 'n1', offset: first.nextOffset });
    expect(last.body).toBe(' body');
    expect(last.nextOffset).toBeUndefined();
    expect(() => readCompactionNote(entries.slice(0, 3), { entryId: 'n1' })).toThrow(/not found/);
    expect(() => readCompactionNote(entries, { entryId: 'other-session' })).toThrow(/not found/);
    expect(() => readCompactionNote(entries, { entryId: 'n1', offset: -1 })).toThrow(/offset/);
    expect(() => readCompactionNote(entries, { entryId: 'n1', limit: 16001 })).toThrow(/limit/);
  });
});
