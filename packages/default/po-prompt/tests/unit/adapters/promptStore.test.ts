import { mkdtemp, readFile, rm, stat, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFileSystemSavedPromptStore } from '../../../src/services/fileSystemPromptStore';
import { createNodeSavedPromptStore, resolvePromptsDirectory } from '../../../src/services/promptStore';

const roots: string[] = [];
const platform = createNodePlatform();
const nodeStore = (agentDir: string) =>
  createNodeSavedPromptStore({
    path: platform.path,
    fs: platform.env(agentDir),
    env: { PI_CODING_AGENT_DIR: agentDir },
    home: agentDir,
  });

async function agentDirectory(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'po-prompt-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('the prompts directory', () => {
  it('follows the agent directory override Pi itself reads', () => {
    expect(
      resolvePromptsDirectory({
        path: platform.path,
        env: { PI_CODING_AGENT_DIR: '/custom/agent' },
        home: '/home/dev',
      }),
    ).toBe(path.join('/custom/agent', 'prompts'));
  });

  it('falls back to the agent directory under the home directory', () => {
    expect(resolvePromptsDirectory({ path: platform.path, env: {}, home: '/home/dev' })).toBe(
      path.join('/home/dev', '.po/agent/prompts'),
    );
  });

  it('uses the injected Windows resolver and separator for relative overrides', () => {
    const home = 'C:\\Users\\dev';
    const override = '..\\shared\\agent';
    expect(resolvePromptsDirectory({ path: path.win32, env: { PI_CODING_AGENT_DIR: override }, home })).toBe(
      path.win32.join(path.win32.resolve(home, override), 'prompts'),
    );
  });

  it('ignores a blank override', () => {
    expect(
      resolvePromptsDirectory({ path: platform.path, env: { PI_CODING_AGENT_DIR: '  ' }, home: '/home/dev' }),
    ).toBe(path.join('/home/dev', '.po/agent/prompts'));
  });
});

describe('the saved prompt store', () => {
  it('reports no prompts before the directory exists', async () => {
    const store = nodeStore(await agentDirectory());

    await expect(store.list()).resolves.toEqual([]);
    await expect(store.has('review')).resolves.toBe(false);
  });

  it('writes a private template Pi can discover', async () => {
    const root = await agentDirectory();
    const store = nodeStore(root);

    const written = await store.save({ name: 'review', description: 'Review the diff', text: 'Review the diff' });

    expect(written.path).toBe(path.join(root, 'prompts', 'review.md'));
    expect(await readFile(written.path, 'utf8')).toBe('---\ndescription: "Review the diff"\n---\nReview the diff\n');
    expect((await stat(written.path)).mode & 0o777).toBe(0o600);
    await expect(store.has('review')).resolves.toBe(true);
  });

  it('keeps prompt content private throughout a save in an existing shared directory', async () => {
    const root = await agentDirectory();
    const directory = path.join(root, 'prompts');
    await mkdir(directory, { mode: 0o755 });
    const filesystem = createNodePlatform().env(root);
    const write = filesystem.writeFile.bind(filesystem);
    const modes: number[] = [];
    vi.spyOn(filesystem, 'writeFile').mockImplementation(async (...args) => {
      const result = await write(...args);
      if (result.ok && args[1] !== '') modes.push((await stat(args[0])).mode & 0o777);
      return result;
    });
    const store = createFileSystemSavedPromptStore({ path: platform.path, fs: filesystem, directory });
    const previousMask = process.umask(0o022);
    try {
      await store.save({ name: 'private', description: 'private prompt', text: 'private prompt' });
      expect(modes).toEqual([0o600]);
    } finally {
      process.umask(previousMask);
    }
  });

  it('lists templates by name and parses them back', async () => {
    const root = await agentDirectory();
    const store = nodeStore(root);
    await store.save({ name: 'ship', description: 'Ship it', text: 'Ship it' });
    await store.save({ name: 'audit', description: 'Audit it', text: 'Audit it' });
    await writeFile(path.join(root, 'prompts', 'notes.txt'), 'ignored', 'utf8');

    await expect(store.list()).resolves.toEqual([
      { name: 'audit', description: 'Audit it', text: 'Audit it' },
      { name: 'ship', description: 'Ship it', text: 'Ship it' },
    ]);
  });

  it('replaces an existing template in place', async () => {
    const root = await agentDirectory();
    const store = nodeStore(root);

    await store.save({ name: 'review', description: 'first', text: 'first' });
    await store.save({ name: 'review', description: 'second', text: 'second' });

    await expect(store.list()).resolves.toEqual([{ name: 'review', description: 'second', text: 'second' }]);
  });

  it('deletes a template and reports a name that was not there', async () => {
    const root = await agentDirectory();
    const store = nodeStore(root);
    await store.save({ name: 'review', description: 'r', text: 'r' });

    await expect(store.remove('review')).resolves.toBe(true);
    await expect(store.list()).resolves.toEqual([]);
    await expect(store.remove('review')).resolves.toBe(false);
  });

  it('treats a symlinked template as saved, as Pi reads it', async () => {
    const root = await agentDirectory();
    const store = nodeStore(root);
    await store.save({ name: 'real', description: 'Real', text: 'Real' });
    await symlink(path.join(root, 'prompts', 'real.md'), path.join(root, 'prompts', 'linked.md'));

    await expect(store.has('linked')).resolves.toBe(true);
    await expect(store.list()).resolves.toEqual([
      { name: 'linked', description: 'Real', text: 'Real' },
      { name: 'real', description: 'Real', text: 'Real' },
    ]);
  });

  it('leaves no temporary file behind when a template cannot be replaced', async () => {
    const root = await agentDirectory();
    const store = nodeStore(root);
    await mkdir(path.join(root, 'prompts', 'folder.md'), { recursive: true });

    await expect(store.save({ name: 'folder', description: 'f', text: 'f' })).rejects.toThrow();
    await expect(stat(path.join(root, 'prompts', 'folder.md.tmp'))).rejects.toThrow();
  });

  it('skips a directory that looks like a template', async () => {
    const root = await agentDirectory();
    const store = nodeStore(root);
    await mkdir(path.join(root, 'prompts', 'folder.md'), { recursive: true });

    await expect(store.list()).resolves.toEqual([]);
    await expect(store.has('folder')).resolves.toBe(false);
  });
});
