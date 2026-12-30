import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createWorkspaceRegistryAsync,
  identifyWorkspaceAsync,
  readWorkspaceMarkerAsync,
  writeWorkspaceMarkerAsync,
} from '@agimon-ai/po-host-node/workspaceRegistry';
import { localWorkspaceRecords } from '@agimon-ai/po-persist/workspaceRecords';
import { afterEach, describe, expect, it, vi } from 'vitest';

const directories: string[] = [];

function temporary(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workspaces-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { force: true, recursive: true });
});

describe('createWorkspaceRegistryAsync', () => {
  it('persists workspace membership independently of sessions', async () => {
    const directory = temporary();
    const registry = await createWorkspaceRegistryAsync({ directory });
    await registry.add({ id: 'one', root: '/repo/one' });
    await registry.add({ id: 'two', root: '/repo/two' });

    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual(registry.list());
    expect(fs.statSync(path.join(directory, 'workspaces.json')).mode & 0o077).toBe(0);

    await registry.remove('one');
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([{ id: 'two', root: '/repo/two' }]);
  });

  it('keeps a chosen display name and drops a blank or non-string one', async () => {
    const directory = temporary();
    const registry = await createWorkspaceRegistryAsync({ directory });
    await registry.add({ id: 'named', root: '/repo/named', name: 'My project' });
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([
      { id: 'named', root: '/repo/named', name: 'My project' },
    ]);

    fs.writeFileSync(
      path.join(directory, 'workspaces.json'),
      JSON.stringify([
        { id: 'blank', root: '/repo/blank', name: '  ' },
        { id: 'number', root: '/repo/number', name: 7 },
      ]),
    );
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([
      { id: 'blank', root: '/repo/blank' },
      { id: 'number', root: '/repo/number' },
    ]);
  });

  it('replaces duplicate identities and ignores invalid persisted entries', async () => {
    const directory = temporary();
    fs.writeFileSync(
      path.join(directory, 'workspaces.json'),
      JSON.stringify([
        { id: 'same', root: '/old' },
        { id: 'same', root: '/duplicate' },
        { id: '', root: '/invalid' },
        { id: 'relative', root: 'relative' },
      ]),
    );
    const onNotice = vi.fn();
    const registry = await createWorkspaceRegistryAsync({ directory, onNotice });

    expect(registry.list()).toEqual([{ id: 'same', root: '/old' }]);
    expect(onNotice).toHaveBeenCalledTimes(2);
    await registry.add({ id: 'same', root: '/new' });
    expect(registry.list()).toEqual([{ id: 'same', root: '/new' }]);
  });

  it('re-reads the file before each write so entries another instance added survive', async () => {
    const directory = temporary();
    const first = await createWorkspaceRegistryAsync({ directory });
    const second = await createWorkspaceRegistryAsync({ directory });
    await first.add({ id: 'a', root: '/repo/a' });
    await second.add({ id: 'b', root: '/repo/b' });
    await first.remove('a');

    expect(first.list()).toEqual([{ id: 'b', root: '/repo/b' }]);
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([{ id: 'b', root: '/repo/b' }]);
  });

  it('keeps memory unchanged when durable persistence fails', async () => {
    const directory = temporary();
    const registry = await createWorkspaceRegistryAsync({ directory });
    await registry.add({ id: 'one', root: '/repo/one' });
    fs.rmSync(path.join(directory, 'workspaces.json'));
    fs.rmSync(directory, { recursive: true });
    fs.writeFileSync(directory, 'not a directory');

    await expect(registry.add({ id: 'two', root: '/repo/two' })).rejects.toThrow('could not be saved');
    expect(registry.list()).toEqual([{ id: 'one', root: '/repo/one' }]);
  });
});

describe('workspace metadata', () => {
  it('preserves the internal session classification through restart and metadata updates', async () => {
    const directory = temporary();
    const registry = await createWorkspaceRegistryAsync({ directory });
    await registry.add({ id: 'sessions', root: '/internal/sessions', kind: 'session' });
    await registry.add({ id: 'sessions', root: '/internal/sessions', name: 'unchanged identity' });
    const restored = await createWorkspaceRegistryAsync({ directory });
    expect(restored.list()).toEqual([
      { id: 'sessions', root: '/internal/sessions', kind: 'session', name: 'unchanged identity' },
    ]);
    await restored.add({ id: 'ordinary', root: '/repo' });
    expect(restored.list()[1]).not.toHaveProperty('kind');
  });
  it('round-trips legacy records and preserves sibling metadata through rename, move and sync', async () => {
    const directory = temporary();
    const legacy = { id: 'legacy', root: '/legacy' };
    fs.writeFileSync(path.join(directory, 'workspaces.json'), JSON.stringify([legacy]));
    const registry = await createWorkspaceRegistryAsync({ directory });
    await registry.add(legacy);
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([legacy]);
    const metadata = { declaration: 'Backend', repositoryId: 'marker', instructions: 'Be precise', sandbox: 'box' };
    await registry.add({ id: 'sibling', root: '/repo', ...metadata });
    await registry.add({ id: 'sibling', root: '/repo', name: 'Renamed' });
    await registry.add({ id: 'sibling', root: '/moved', name: 'Renamed' });
    await registry.add({ id: 'sibling', root: '/moved', instructions: undefined });
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([
      legacy,
      { id: 'sibling', root: '/moved', ...metadata },
    ]);
  });

  it('sets and clears only instructions, preserving the sibling and every other field', async () => {
    const directory = temporary();
    const registry = await createWorkspaceRegistryAsync({ directory });
    const record = {
      id: 'one',
      root: '/repo',
      name: 'One',
      declaration: 'Backend',
      repositoryId: 'marker',
      sandbox: 'box',
    };
    const sibling = { id: 'two', root: '/repo', declaration: 'Frontend', instructions: 'Keep me' };
    await registry.add(record);
    await registry.add(sibling);
    await registry.setInstructions('one', 'New instructions');
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([
      { ...record, instructions: 'New instructions' },
      sibling,
    ]);
    await registry.setInstructions('missing', 'ignored');
    await registry.setInstructions('one', undefined);
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([record, sibling]);
    await registry.setInstructions('one', 'Again');
    await registry.setInstructions('one', '');
    expect(registry.list()).toEqual([record, sibling]);
  });
});

describe('workspace sandbox', () => {
  it('keeps a provider id and drops an empty or non-string one', async () => {
    const directory = temporary();
    fs.writeFileSync(
      path.join(directory, 'workspaces.json'),
      JSON.stringify([
        { id: 'boxed', root: '/repo/boxed', sandbox: 'container' },
        { id: 'empty', root: '/repo/empty', sandbox: '' },
        { id: 'number', root: '/repo/number', sandbox: 7 },
      ]),
    );
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([
      { id: 'boxed', root: '/repo/boxed', sandbox: 'container' },
      { id: 'empty', root: '/repo/empty' },
      { id: 'number', root: '/repo/number' },
    ]);
  });

  it('survives a rename, a move and a sync re-add that omit the key', async () => {
    const directory = temporary();
    const registry = await createWorkspaceRegistryAsync({ directory });
    await registry.add({ id: 'boxed', root: '/repo/boxed', sandbox: 'container' });
    await registry.add({ id: 'boxed', root: '/repo/boxed', name: 'Renamed' });
    await registry.add({ id: 'boxed', root: '/moved/boxed', name: 'Renamed' });
    await registry.add({ id: 'boxed', root: '/moved/boxed' });
    const expected = [{ id: 'boxed', root: '/moved/boxed', sandbox: 'container' }];
    expect(registry.list()).toEqual(expected);
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual(expected);
  });

  it('changes or clears only through setSandbox, and ignores an unknown id', async () => {
    const directory = temporary();
    const registry = await createWorkspaceRegistryAsync({ directory });
    await registry.add({ id: 'one', root: '/repo/one', name: 'One' });
    await registry.setSandbox('one', 'container');
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([
      { id: 'one', root: '/repo/one', name: 'One', sandbox: 'container' },
    ]);
    await registry.setSandbox('one', undefined);
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([
      { id: 'one', root: '/repo/one', name: 'One' },
    ]);
    await registry.setSandbox('missing', 'container');
    expect(registry.list()).toHaveLength(1);
    // Callers use setSandbox; an add never clears it, even with an explicit `sandbox: undefined`.
    await registry.add({ id: 'one', root: '/repo/one', sandbox: 'container' });
    await registry.add({ id: 'one', root: '/repo/one', sandbox: undefined });
    expect(registry.list()).toEqual([{ id: 'one', root: '/repo/one', sandbox: 'container' }]);
    expect((await createWorkspaceRegistryAsync({ directory })).list()).toEqual([
      { id: 'one', root: '/repo/one', sandbox: 'container' },
    ]);
  });

  it('lists the local records without a sandbox', () => {
    expect(
      localWorkspaceRecords([
        { id: 'a', root: '/a' },
        { id: 'b', root: '/b', sandbox: 'container' },
      ]),
    ).toEqual([{ id: 'a', root: '/a' }]);
  });
});

describe('identifyWorkspaceAsync', () => {
  const records = [
    { id: 'legacy0123456789ab', root: '/repo/main' },
    { id: 'other', root: '/repo/other' },
  ];

  it('keeps a recorded id, legacy path hashes included, for its exact root', async () => {
    expect(await identifyWorkspaceAsync({ records, checkoutRoot: '/repo/main', marker: 'other' })).toEqual({
      id: 'legacy0123456789ab',
      root: '/repo/main',
      moved: false,
    });
  });

  it('joins another checkout of an admitted repository to its workspace', async () => {
    expect(
      await identifyWorkspaceAsync({
        records,
        checkoutRoot: '/elsewhere/feature',
        marker: 'other',
        exists: () => true,
      }),
    ).toEqual({ id: 'other', root: '/repo/other', moved: false });
  });

  it('rebinds a workspace whose repository moved', async () => {
    expect(
      await identifyWorkspaceAsync({ records, checkoutRoot: '/moved/other', marker: 'other', exists: () => false }),
    ).toEqual({
      id: 'other',
      root: '/moved/other',
      moved: true,
    });
  });

  it('mints a new id for an unknown checkout, or reuses its marker', async () => {
    expect(await identifyWorkspaceAsync({ records, checkoutRoot: '/new', newId: () => 'fresh' })).toEqual({
      id: 'fresh',
      root: '/new',
      moved: false,
    });
    expect(await identifyWorkspaceAsync({ records, checkoutRoot: '/new', marker: 'forgotten' })).toMatchObject({
      id: 'forgotten',
    });
  });
});

describe('declared workspace identity', () => {
  const records = [
    { id: 'backend', root: '/repo', declaration: 'Backend', repositoryId: 'marker' },
    { id: 'frontend', root: '/repo', declaration: 'Frontend', repositoryId: 'marker' },
  ];

  it('resolves each sibling by declaration, independent of its display name', async () => {
    for (const record of records) {
      expect(await identifyWorkspaceAsync({ records, checkoutRoot: '/repo', declaration: record.declaration })).toEqual(
        {
          id: record.id,
          root: '/repo',
          moved: false,
        },
      );
    }
    expect((await identifyWorkspaceAsync({ records, checkoutRoot: '/repo' })).id).toBe('backend');
    expect(
      (await identifyWorkspaceAsync({ records: [...records, { id: 'plain', root: '/repo' }], checkoutRoot: '/repo' }))
        .id,
    ).toBe('plain');
  });

  it('allocates a fresh sibling id rather than stealing the marker owner or another declaration', async () => {
    expect(
      await identifyWorkspaceAsync({
        records,
        checkoutRoot: '/repo',
        marker: 'marker',
        declaration: 'New',
        newId: () => 'fresh',
      }),
    ).toEqual({ id: 'fresh', root: '/repo', moved: false });
  });

  it('joins and relocates siblings by marker membership after the marker owner is removed', async () => {
    for (const record of records) {
      expect(
        await identifyWorkspaceAsync({
          records,
          checkoutRoot: '/worktree',
          marker: 'marker',
          declaration: record.declaration,
          exists: () => true,
        }),
      ).toEqual({ id: record.id, root: '/repo', moved: false });
      expect(
        await identifyWorkspaceAsync({
          records,
          checkoutRoot: '/moved',
          marker: 'marker',
          declaration: record.declaration,
          exists: () => false,
        }),
      ).toEqual({ id: record.id, root: '/moved', moved: true });
    }
    expect(
      (await identifyWorkspaceAsync({ records, checkoutRoot: '/worktree', marker: 'marker', exists: () => true })).id,
    ).toBe('backend');
    expect(
      (
        await identifyWorkspaceAsync({
          records: [...records, { id: 'plain', root: '/repo', repositoryId: 'marker' }],
          checkoutRoot: '/worktree',
          marker: 'marker',
          exists: () => true,
        })
      ).id,
    ).toBe('plain');
  });

  it('does not rewrite a shared marker when its original owner is removed', async () => {
    const directory = temporary();
    const root = temporary();
    fs.mkdirSync(path.join(root, '.git'));
    await writeWorkspaceMarkerAsync(root, 'owner');
    const registry = await createWorkspaceRegistryAsync({ directory });
    await registry.add({ id: 'owner', root });
    await registry.add({ id: 'sibling', root, repositoryId: 'owner', declaration: 'Backend' });
    await registry.remove('owner');
    expect(await readWorkspaceMarkerAsync(root)).toBe('owner');
    expect(
      await identifyWorkspaceAsync({
        records: registry.list(),
        checkoutRoot: '/worktree',
        marker: await readWorkspaceMarkerAsync(root),
        declaration: 'Backend',
      }),
    ).toEqual({ id: 'sibling', root, moved: false });
  });
});

describe('workspace marker', () => {
  it('lives in the git data shared by every worktree of the repository', async () => {
    const main = temporary();
    fs.mkdirSync(path.join(main, '.git', 'worktrees', 'feature'), { recursive: true });
    fs.writeFileSync(path.join(main, '.git', 'worktrees', 'feature', 'commondir'), '../..\n');
    const feature = temporary();
    fs.writeFileSync(path.join(feature, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'feature')}\n`);

    expect(await readWorkspaceMarkerAsync(main)).toBeUndefined();
    expect(await writeWorkspaceMarkerAsync(main, 'workspace-id')).toBe(true);
    expect(await readWorkspaceMarkerAsync(feature)).toBe('workspace-id');
  });

  it('has nowhere to live outside a git checkout', async () => {
    const plain = temporary();
    expect(await writeWorkspaceMarkerAsync(plain, 'workspace-id')).toBe(false);
    expect(await readWorkspaceMarkerAsync(plain)).toBeUndefined();
  });
});
