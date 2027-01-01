import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { createWorkspaceSourceReader, readPoConfigSourcesAsync } from '../src/exports/layeredConfig';
import { testFs, ioContext } from './testFs';

const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function workspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-layered-async-')));
  temporaries.push(root);
  return { home: path.join(root, 'home'), repo: path.join(root, 'repo'), env: createNodePlatform().env(root) };
}

function write(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text);
}

describe('readPoConfigSourcesAsync', () => {
  it('rechecks repository contents and isolates callers of the workspace reader', async () => {
    const { env, home, repo } = workspace();
    const parse = createWorkspaceSourceReader();
    const file = path.join(repo, '.po', 'presets.yaml');
    const read = () =>
      readPoConfigSourcesAsync<{ items: string[] }>(env, 'presets.yaml', repo, context, home, {}, path, parse);
    write(file, 'items: [one]');
    (await read())[0]!.document.items.push('private');
    expect((await read())[0]!.document.items).toEqual(['one']);
    write(file, 'items: [two]');
    expect((await read())[0]!.document.items).toEqual(['two']);
    fs.unlinkSync(file);
    expect(await read()).toEqual([]);
  });

  it('keeps both layers isolated and never reuses another home or a stale parse', async () => {
    const { env, home, repo } = workspace();
    const parse = createWorkspaceSourceReader();
    const read = (dir: string) =>
      readPoConfigSourcesAsync<{ items: string[] }>(env, 'domains.yaml', repo, context, dir, {}, path, parse);
    const global = path.join(home, '.po', 'domains.yaml');
    write(global, 'items: [global]');
    write(path.join(repo, '.po', 'domains.yaml'), 'items: [repo]');
    for (const source of await read(home)) source.document.items.push('private');
    expect((await read(home)).map((s) => s.document.items)).toEqual([['global'], ['repo']]);
    expect((await read(path.join(home, 'other'))).map((s) => s.document.items)).toEqual([['repo']]);
    write(global, 'items: [');
    await expect(read(home)).rejects.toThrow();
    write(global, 'items: [changed]');
    expect((await read(home))[0]!.document.items).toEqual(['changed']);
  });
  it('reads no sources when nothing exists, like the workspace-independent reader', async () => {
    const { env, home, repo } = workspace();
    expect(await readPoConfigSourcesAsync(env, 'presets.yaml', repo, context, home, undefined, path)).toEqual([]);
    expect(await readPoConfigSourcesAsync(testFs, 'presets.yaml', repo, ioContext, home, undefined, path)).toEqual([]);
  });

  it('returns the same sources as the workspace-independent reader, skipping empty files, global first', async () => {
    const { env, home, repo } = workspace();
    write(path.join(home, '.po', 'presets.yaml'), 'modes:\n  a: { x: 1 }\n');
    write(path.join(repo, '.po', 'presets.yaml'), '');
    const reference = await readPoConfigSourcesAsync(testFs, 'presets.yaml', repo, ioContext, home, undefined, path);
    expect(reference).toHaveLength(1);
    expect(await readPoConfigSourcesAsync(env, 'presets.yaml', repo, context, home, undefined, path)).toEqual(
      reference,
    );

    write(path.join(repo, '.po', 'presets.yaml'), 'modes:\n  b: { y: 2 }\n');
    const both = await readPoConfigSourcesAsync(testFs, 'presets.yaml', repo, ioContext, home, undefined, path);
    expect(both.map((source) => source.baseDirectory)).toEqual([path.join(home, '.po'), repo]);
    expect(await readPoConfigSourcesAsync(env, 'presets.yaml', repo, context, home, undefined, path)).toEqual(both);
  });
});
