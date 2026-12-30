import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSessionFilesApi } from '../../../../../src/server/sessionFilesApi';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
describe('session file completion', () => {
  it('lists only files inside the owning cwd, excludes dependencies, and does not follow directory links', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-files-'));
    roots.push(root);
    const cwd = path.join(root, 'repo');
    fs.mkdirSync(path.join(cwd, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(root, 'other'));
    fs.writeFileSync(path.join(cwd, 'readme.md'), 'local');
    fs.writeFileSync(path.join(root, 'other', 'secret.md'), 'outside');
    fs.writeFileSync(path.join(cwd, 'node_modules', 'dependency.md'), 'dependency');
    fs.symlinkSync(path.join(root, 'other'), path.join(cwd, 'linked'), 'dir');
    const handler = createSessionFilesApi({ fs: createNodePlatform().env(cwd) }).start({
      scope: 'session',
      sessionId: 'one',
      cwd,
      onNotice() {},
    });
    try {
      expect(await (await handler.fetch(new Request('http://files/?q=README'))).json()).toEqual({
        files: ['readme.md'],
      });
      expect(await (await handler.fetch(new Request('http://files/?q=.md'))).json()).toEqual({ files: ['readme.md'] });
      expect((await handler.fetch(new Request(`http://files/?q=${'a'.repeat(257)}`))).status).toBe(400);
    } finally {
      handler.close();
    }
    expect((await handler.fetch(new Request('http://files/'))).status).toBe(503);
  });

  it('prunes directories and files the project ignores through .gitignore and .poignore', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-files-'));
    roots.push(cwd);
    fs.writeFileSync(path.join(cwd, '.gitignore'), '.nx-cache/\n*.log\n');
    fs.writeFileSync(path.join(cwd, '.poignore'), 'notes/\n');
    fs.mkdirSync(path.join(cwd, '.nx-cache', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'notes'));
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.writeFileSync(path.join(cwd, '.nx-cache', 'deep', 'cached.ts'), 'cached');
    fs.writeFileSync(path.join(cwd, 'notes', 'scratch.ts'), 'scratch');
    fs.writeFileSync(path.join(cwd, 'debug.log'), 'noise');
    fs.writeFileSync(path.join(cwd, 'src', 'kept.ts'), 'kept');
    const handler = createSessionFilesApi({ fs: createNodePlatform().env(cwd) }).start({
      scope: 'session',
      sessionId: 'one',
      cwd,
      onNotice() {},
    });
    try {
      expect(await (await handler.fetch(new Request('http://files/?q='))).json()).toEqual({
        files: ['.gitignore', '.poignore', 'src/', 'src/kept.ts'],
      });
      // A folder is completable, so the @ popup can name a whole directory.
      expect(await (await handler.fetch(new Request('http://files/?q=src'))).json()).toEqual({
        files: ['src/', 'src/kept.ts'],
      });
    } finally {
      handler.close();
    }
  });

  it('does not apply legacy ignore rules when Po has no ignore file', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-files-'));
    roots.push(cwd);
    fs.writeFileSync(path.join(cwd, '.doomignore'), '*.log\n');
    fs.writeFileSync(path.join(cwd, 'debug.log'), 'visible');
    const handler = createSessionFilesApi({ fs: createNodePlatform().env(cwd) }).start({
      scope: 'session',
      sessionId: 'one',
      cwd,
      onNotice() {},
    });
    try {
      expect(await (await handler.fetch(new Request('http://files/?q=.log'))).json()).toEqual({ files: ['debug.log'] });
      expect(fs.readFileSync(path.join(cwd, '.doomignore'), 'utf8')).toBe('*.log\n');
    } finally {
      handler.close();
    }
  });

  it('lists everything when the project declares no ignore rules', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-files-'));
    roots.push(cwd);
    fs.writeFileSync(path.join(cwd, 'debug.log'), 'noise');
    const handler = createSessionFilesApi({ fs: createNodePlatform().env(cwd) }).start({
      scope: 'session',
      sessionId: 'one',
      cwd,
      onNotice() {},
    });
    try {
      expect(await (await handler.fetch(new Request('http://files/?q='))).json()).toEqual({ files: ['debug.log'] });
    } finally {
      handler.close();
    }
  });

  it('matches ordered path fragments, ranks contiguous matches first, and treats punctuation literally', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-files-'));
    roots.push(cwd);
    for (const file of [
      'packages/cli/index.ts',
      'packages/a-cli/src/index.ts',
      'packages/core/po-cli/src/index.ts',
      'packages/po-cli[1]/src/index.ts',
      'packages/po-core/index.ts',
      'cli/packages/index.ts',
      'packages-cli/index.ts',
    ]) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), '');
    }
    const handler = createSessionFilesApi({ fs: createNodePlatform().env(cwd) }).start({
      scope: 'session',
      sessionId: 'one',
      cwd,
      onNotice() {},
    });
    try {
      const search = async (query: string): Promise<{ files: string[] }> => {
        const response = await handler.fetch(new Request(`http://files/?q=${encodeURIComponent(query)}`));
        expect(response.status).toBe(200);
        return (await response.json()) as { files: string[] };
      };
      const folders = await search('packages/cli');
      expect(folders.files.slice(0, 2)).toEqual(['packages/cli/', 'packages/cli/index.ts']);
      expect(folders.files).toEqual(expect.arrayContaining(['packages/a-cli/', 'packages/core/po-cli/']));
      expect(await search('PACKAGES/CLI/INDEX.TS')).toEqual({
        files: [
          'packages/cli/index.ts',
          'packages/a-cli/src/index.ts',
          'packages/core/po-cli/src/index.ts',
          'packages/po-cli[1]/src/index.ts',
        ],
      });
      expect(await search('packages/cli[1]/index.ts')).toEqual({ files: ['packages/po-cli[1]/src/index.ts'] });
    } finally {
      handler.close();
    }
  });

  it.each(['boomli', 'apps/boomli'])(
    'returns matching paths before walking an unrelated deep tree (%s)',
    async (query) => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-files-'));
      roots.push(cwd);
      fs.mkdirSync(path.join(cwd, 'apps', 'boomlink-app'), { recursive: true });
      fs.mkdirSync(path.join(cwd, 'zzz', 'unrelated'), { recursive: true });
      const readdir = fs.promises.readdir.bind(fs.promises);
      const read = vi.spyOn(fs.promises, 'readdir').mockImplementation(((directory: string, options: unknown) => {
        if (directory === path.join(cwd, 'zzz')) throw new Error('Unrelated subtree should not be scanned.');
        return readdir(directory, options as { withFileTypes: true });
      }) as typeof fs.promises.readdir);
      for (let index = 0; index < 60; index++) {
        fs.writeFileSync(path.join(cwd, 'apps', 'boomlink-app', `file-${index}.ts`), '');
      }
      const handler = createSessionFilesApi({ fs: createNodePlatform().env(cwd) }).start({
        scope: 'session',
        sessionId: 'one',
        cwd,
        onNotice() {},
      });
      try {
        const response = await handler.fetch(new Request(`http://files/?q=${encodeURIComponent(query)}`));
        expect(response.status).toBe(200);
        const body = (await response.json()) as { files: string[] };
        expect(body.files).toHaveLength(50);
        expect(body.files[0]).toBe('apps/boomlink-app/');
        expect(body.files[1]).toMatch(/^apps\/boomlink-app\/file-/u);
      } finally {
        read.mockRestore();
        handler.close();
      }
    },
  );
});
