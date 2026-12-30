import { expect, it, vi } from 'vitest';

import { artifactRoot } from '../src/services/artifactFiles/artifactPaths';
import { resolveWorkspaceArtifactRoot } from '../src/services/artifactFiles/customRoot.edge';
import { testPath } from './testPath';

it('pins virtual checkout metadata exclusively without letting configuration select storage', async () => {
  const publishExclusive = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  const resolve = (parent: string) =>
    resolveWorkspaceArtifactRoot(testPath, '/workspace/tree', parent, 's_1', { publishExclusive });
  const root = await resolve('.po/output');
  expect(root).toBe(artifactRoot(testPath, 's_1', {}, '/home/po'));
  expect(publishExclusive).toHaveBeenCalledWith({
    sessionId: 's_1',
    virtualRoot: '/workspace/tree/.po/output/s_1',
    root,
  });
  await expect(resolve('another')).rejects.toMatchObject({ status: 409 });
  publishExclusive.mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(resolve('another')).rejects.toThrow('storage unavailable');
});

it.each([
  ['/workspace-other', 'a', 's'],
  ['/workspace/../workspace', 'a', 's'],
  ['/workspace', '../other', 's'],
  ['/workspace', '/workspace/other', 's'],
  ['/workspace', 'a\\b', 's'],
  ['/workspace', 'a', '../other'],
])('rejects invalid admission %s %s %s before publication', async (workspace, parent, session) => {
  const publishExclusive = vi.fn();
  await expect(
    resolveWorkspaceArtifactRoot(testPath, workspace, parent, session, { publishExclusive }),
  ).rejects.toMatchObject({
    status: 400,
  });
  expect(publishExclusive).not.toHaveBeenCalled();
});

it('allows validation but refuses admission without an exclusive metadata store', async () => {
  await expect(resolveWorkspaceArtifactRoot(testPath, '/workspace', 'a', 'preview', 'preview')).resolves.toBe(
    artifactRoot(testPath, 'preview', {}, '/home/po'),
  );
  await expect(resolveWorkspaceArtifactRoot(testPath, '/workspace', 'a', 'preview')).rejects.toMatchObject({
    status: 503,
  });
});
