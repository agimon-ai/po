/// <reference types="@cloudflare/workers-types" />
import { artifactRoot, hostArtifactRoot } from '@agimon-ai/po-artifact/artifactFiles';
import { expect, it, vi } from 'vitest';

import { artifactPath } from '../src/composition/artifactPath';
import { RoutedFileStore } from '../src/composition/computerFileStore';
import { DO_HOME, type FileStore } from '../src/composition/doFileSystem';
import { artifactRoutes } from '../src/composition/r2FileStore';
import { SessionObjectMutations } from '../src/composition/sessionObjectMutations';
import { parentArtifactRoute } from '../src/composition/subagentArtifacts';
import { SubagentWorkspaceTarget } from '../src/composition/subagents';
import { DestinationTaken } from '../src/dataTypes/doFileSystemErrors';
import { fileFixture } from './support/fileFixture';

vi.mock('cloudflare:workers', () => ({ RpcTarget: class {} }));
vi.mock('../src/composition/remoteChildSession', () => ({}));

const parent = artifactRoot(artifactPath, 'parent', {}, DO_HOME);
const child = artifactRoot(artifactPath, 'run', {}, DO_HOME);
const file = { path: parent + '/a', size: 3, kind: 'file' as const, mtimeMs: 0, r2Version: 'v', r2Etag: 'etag' };
function fixture() {
  const store = {
    get: vi.fn(() => file),
    children: vi.fn(() => [file]),
    put: vi.fn(),
    move: vi.fn(),
    delete: vi.fn(),
    changed: vi.fn(),
    load: vi.fn(),
    openRange: vi.fn(async () => new Uint8Array([2])),
  };
  const capability = new SubagentWorkspaceTarget(store as unknown as FileStore, 'parent', 'run');
  return { store, capability, ...parentArtifactRoute(() => capability, 'run') };
}

it('uses parent routed paths and version-pinned ranges without exposing parent paths', async () => {
  const { store, root, rows } = fixture();
  expect(root).toBe(child);
  const local = { ...file, path: child + '/a' };
  expect(await rows.get(local.path)).toEqual(local);
  expect(store.get).toHaveBeenCalledWith(file.path);
  expect(await rows.children(child)).toEqual([local]);
  expect(store.children).toHaveBeenCalledWith(parent);
  expect(await rows.openRange!(local, 1, 1)).toEqual(new Uint8Array([2]));
  expect(store.openRange).toHaveBeenCalledWith(file, 1, 1);
  expect(store.load).not.toHaveBeenCalled();
  await rows.load(local);
  expect(store.load).toHaveBeenCalledWith(file);
});

it('retains quota failures, exclusive writes and parent watcher notifications', async () => {
  const { store, rows } = fixture();
  const bytes = new Uint8Array([1]);
  store.put
    .mockRejectedValueOnce(new Error('quota'))
    .mockRejectedValueOnce(new DestinationTaken({ target: file.path }));
  await expect(rows.put(child + '/a', 'file', bytes)).rejects.toThrow('quota');
  await expect(rows.put(child + '/a', 'file', bytes, true)).rejects.toBeInstanceOf(DestinationTaken);
  expect(store.changed).not.toHaveBeenCalled();
  await rows.put(child + '/a', 'file', bytes, true);
  expect(store.put).toHaveBeenLastCalledWith(file.path, 'file', bytes, true);
  expect(store.changed).toHaveBeenCalledWith(file.path);
  await rows.move(child + '/a', child + '/b', true);
  expect(store.move).toHaveBeenCalledWith(file.path, parent + '/b', true);
  await rows.delete(child + '/b');
  expect(store.delete).toHaveBeenCalledWith(parent + '/b');
});

it('rejects traversal, forged rows, shelf and other sessions at the RPC boundary', async () => {
  const { store, capability } = fixture();
  for (const path of [
    parent,
    hostArtifactRoot(artifactPath, {}, DO_HOME),
    child + '-other/a',
    child + '/../parent/a',
    child + '/a//b',
    child + '/a\\b',
    child + '/a\0',
    '/workspace/../private',
  ]) {
    await expect(capability.put(path, 'file', null)).rejects.toThrow();
    await expect(capability.openRange({ ...file, path }, 0, 1)).rejects.toThrow();
  }
  await expect(capability.move(child, '/workspace/a')).rejects.toThrow();
  expect(store.put).not.toHaveBeenCalled();
  expect(store.openRange).not.toHaveBeenCalled();
  expect(store.move).not.toHaveBeenCalled();
  await capability.get('/workspace/a');
  expect(store.get).toHaveBeenCalledWith('/workspace/a');
});

it.each(['orgs/org/sessions/parent/', 'v2/orgs/org/workspaces/ws/sessions/parent/artifacts/'])(
  'checks the parent quota at %s before writing',
  async (prefix) => {
    const { files, database, storage } = fileFixture();
    try {
      const bucket = { put: vi.fn(), head: vi.fn().mockResolvedValue(null) };
      const mutations = new SessionObjectMutations(storage, bucket as unknown as R2Bucket, prefix, async () => {});
      database.prepare('UPDATE session_artifact_quota SET ready=1,used_bytes=? WHERE id=1').run(32 * 1024 * 1024);
      const hosted = prefix.startsWith('v2/') ? { shelf: 'v2/orgs/org/shared/shelf/', artifacts: prefix } : undefined;
      const routes = artifactRoutes(
        bucket as unknown as R2Bucket,
        'orgs/org',
        'parent',
        'parent',
        hosted,
        undefined,
        mutations,
      );
      const capability = new SubagentWorkspaceTarget(new RoutedFileStore(files, routes), 'parent', 'run');
      const { rows } = parentArtifactRoute(() => capability, 'run');
      await expect(rows.put(child + '/a', 'file', new Uint8Array([2]))).rejects.toThrow('quota exceeded');
      expect(bucket.head).toHaveBeenCalledWith(prefix + 'a');
      expect(bucket.put).not.toHaveBeenCalled();
    } finally {
      database.close();
    }
  },
);
