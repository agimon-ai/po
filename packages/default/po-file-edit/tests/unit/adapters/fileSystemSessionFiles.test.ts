import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readSessionFilesFrom } from '../../../src/services/fileSystemSessionFiles';
import { readSessionFiles } from '../../../src/services/webFilesChannel/sync';

const nativePath = createNodePlatform().path;

let root: string;
let timelinePath: string;

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const read = () =>
  readSessionFilesFrom(nativePath, createNodePlatform({ homeDirectory: root }).env(root), timelinePath, root);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-fs-channel-'));
  timelinePath = path.join(root, 'timeline.jsonl');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A file the timeline names that is actually there, which is what a row requires. */
function place(relative: string): string {
  const filePath = path.join(root, relative);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, 'content');
  return filePath;
}

describe('readSessionFilesFrom', () => {
  it('presents the timeline as rows, newest first, relative to the session', async () => {
    const edited = place('src/a.ts');
    const scanned = place('b.txt');
    fs.writeFileSync(
      timelinePath,
      [
        line({ version: 2, path: edited, tool: 'edit', at: 10, origin: 'tool', before: 'b' }),
        line({ version: 2, path: edited, tool: 'edit', at: 30, origin: 'tool', before: 'b' }),
        line({ version: 2, path: scanned, tool: 'bash', at: 20, origin: 'scan', verified: true }),
      ].join(''),
    );
    expect(await read()).toEqual([
      { path: edited, relPath: path.join('src', 'a.ts'), tool: 'edit', at: 30, count: 2, diffable: true },
      { path: scanned, relPath: 'b.txt', tool: 'bash', at: 20, count: 1, diffable: false },
    ]);
  });

  it('gives the rows the Node reader gives for the same timeline', async () => {
    const edited = place('src/a.ts');
    const touched = place('touched.txt');
    fs.writeFileSync(
      timelinePath,
      [
        line({ version: 2, path: edited, tool: 'edit', at: 10, origin: 'tool', before: 'b' }),
        line({ version: 2, path: touched, tool: 'bash', at: 20, origin: 'scan' }),
        line({ version: 1, path: touched, tool: 'bash', at: 30 }),
      ].join(''),
    );
    expect(await read()).toEqual(
      await readSessionFiles(nativePath, createNodePlatform({ homeDirectory: root }).env(root), timelinePath, root),
    );
    expect((await read()).map((row) => row.relPath)).toEqual([path.join('src', 'a.ts')]);
  });

  it('leaves out a file the session changed and then deleted', async () => {
    const kept = place('kept.ts');
    const removed = place('removed.ts');
    fs.writeFileSync(
      timelinePath,
      [
        line({ version: 2, path: kept, tool: 'edit', at: 10, origin: 'tool', before: 'b' }),
        line({ version: 2, path: removed, tool: 'bash', at: 20, origin: 'scan', verified: true }),
      ].join(''),
    );
    fs.rmSync(removed);
    expect((await read()).map((row) => row.relPath)).toEqual(['kept.ts']);
  });

  it('leaves out a path the timeline names that is a directory rather than a file', async () => {
    fs.mkdirSync(path.join(root, 'a-directory'));
    fs.writeFileSync(
      timelinePath,
      line({ version: 2, path: path.join(root, 'a-directory'), tool: 'bash', at: 10, origin: 'scan', verified: true }),
    );
    expect(await read()).toEqual([]);
  });

  it('filters rows through the project .poignore while preserving visible metadata and order', async () => {
    const kept = place('src/kept.ts');
    const ignored = place('generated.log');
    fs.writeFileSync(
      timelinePath,
      [
        line({ version: 2, path: kept, tool: 'edit', at: 10, origin: 'tool', before: 'before' }),
        line({ version: 2, path: ignored, tool: 'bash', at: 20, origin: 'scan', verified: true }),
      ].join(''),
    );
    fs.writeFileSync(path.join(root, '.poignore'), '*.log\n');
    expect(await read()).toEqual([
      { path: kept, relPath: path.join('src', 'kept.ts'), tool: 'edit', at: 10, count: 1, diffable: true },
    ]);
  });

  it('fails open when .poignore cannot be read', async () => {
    const kept = place('kept.ts');
    fs.writeFileSync(
      timelinePath,
      line({ version: 2, path: kept, tool: 'edit', at: 10, origin: 'tool', before: 'before' }),
    );
    fs.mkdirSync(path.join(root, '.poignore'));
    expect((await read()).map((row) => row.relPath)).toEqual(['kept.ts']);
  });

  it('answers nothing for a session that has changed nothing yet', async () => {
    expect(await read()).toEqual([]);
  });
});
