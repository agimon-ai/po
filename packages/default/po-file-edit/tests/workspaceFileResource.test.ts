import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createWorkspaceFileProvider } from '../src/services/workspaceFileResource';

const nativePath = createNodePlatform().path;

describe('workspace file audit resource provider', () => {
  let root: string;
  let outside: string;
  const realFiles = {
    async realpath(target: string): Promise<string | undefined> {
      try {
        return await realpath(target);
      } catch {
        return undefined;
      }
    },
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'po-ws-res-'));
    outside = await mkdtemp(join(tmpdir(), 'po-ws-out-'));
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'app.ts'), 'export {};\n', 'utf8');
    await writeFile(join(outside, 'secret.txt'), 'secret\n', 'utf8');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it('canonicalizes admitted file paths and workspace.file refs', async () => {
    const provider = createWorkspaceFileProvider({
      path: nativePath,
      workspaceId: 'ws-1',
      rootPath: root,
      files: realFiles,
    });

    expect(await provider.canonicalize({ kind: 'file', path: join(root, 'src', 'app.ts') })).toEqual({
      kind: 'workspace.file',
      scope: 'ws-1',
      id: 'src/app.ts',
    });
    expect(await provider.canonicalize({ kind: 'workspace.file', scope: 'ws-1', id: 'src/app.ts' })).toEqual({
      kind: 'workspace.file',
      scope: 'ws-1',
      id: 'src/app.ts',
    });
    expect(await provider.canRead({ kind: 'workspace.file', scope: 'ws-1', id: 'src/app.ts' })).toBe(true);
  });

  it('rejects traversal, NUL bytes, wrong scope, unadmitted roots, and root itself', async () => {
    const provider = createWorkspaceFileProvider({
      path: nativePath,
      workspaceId: 'ws-1',
      rootPath: root,
      files: realFiles,
    });

    expect(await provider.canonicalize({ kind: 'file', path: join(root, '..', 'outside.txt') })).toBeUndefined();
    expect(await provider.canonicalize({ kind: 'file', path: join(outside, 'secret.txt') })).toBeUndefined();
    expect(await provider.canonicalize({ kind: 'file', path: join(root, 'src\0app.ts') })).toBeUndefined();
    expect(await provider.canonicalize({ kind: 'file', path: root })).toBeUndefined();
    expect(
      await provider.canonicalize({ kind: 'workspace.file', scope: 'ws-other', id: 'src/app.ts' }),
    ).toBeUndefined();
    expect(await provider.canRead({ kind: 'workspace.file', scope: 'ws-other', id: 'src/app.ts' })).toBe(false);
    expect(await provider.canRead({ kind: 'workspace.file', scope: 'ws-1', id: '../secret.txt' })).toBe(false);
  });

  it('rejects symlink escapes for both existing and missing targets', async () => {
    const linkDir = join(root, 'escape');
    await symlink(outside, linkDir);
    const provider = createWorkspaceFileProvider({
      path: nativePath,
      workspaceId: 'ws-1',
      rootPath: root,
      files: realFiles,
    });

    expect(await provider.canonicalize({ kind: 'file', path: join(linkDir, 'secret.txt') })).toBeUndefined();
    expect(await provider.canonicalize({ kind: 'file', path: join(linkDir, 'missing.txt') })).toBeUndefined();
    expect(await provider.canRead({ kind: 'workspace.file', scope: 'ws-1', id: 'escape/secret.txt' })).toBe(false);
    expect(await provider.canRead({ kind: 'workspace.file', scope: 'ws-1', id: 'escape/missing.txt' })).toBe(false);
  });

  it('admits missing files whose deepest existing ancestor is inside the workspace root', async () => {
    const provider = createWorkspaceFileProvider({
      path: nativePath,
      workspaceId: 'ws-1',
      rootPath: root,
      files: realFiles,
    });
    const missing = join(root, 'src', 'deleted.ts');

    expect(await provider.canonicalize({ kind: 'file', path: missing })).toEqual({
      kind: 'workspace.file',
      scope: 'ws-1',
      id: 'src/deleted.ts',
    });
    expect(await provider.canRead({ kind: 'workspace.file', scope: 'ws-1', id: 'src/deleted.ts' })).toBe(true);
  });
});
