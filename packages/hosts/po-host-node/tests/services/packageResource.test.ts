import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { nodePackageResource, packageResourcePath, readPackageResource } from '../../src/services/packageResource';

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'po-pkg-'));
  writeFileSync(path.join(root, 'package.json'), '{"name":"fixture"}');
  writeFileSync(path.join(root, 'llms.txt'), 'index body');
  mkdirSync(path.join(root, 'src/extensions/workspaces/sessions/(backend)/_lib'), { recursive: true });
  mkdirSync(path.join(root, 'dist/src/extensions/workspaces/sessions/(backend)/_lib'), { recursive: true });
  return {
    root,
    source: pathToFileURL(path.join(root, 'src/extensions/workspaces/sessions/(backend)/_lib/root.server.ts')),
    bundled: pathToFileURL(path.join(root, 'dist/src/extensions/workspaces/sessions/(backend)/_lib/root.server.mjs')),
  };
}

describe('packageResource (Node)', () => {
  it('resolves from the source tree and from the deeper bundled tree alike', async () => {
    const { root, source, bundled } = fixture();
    expect(packageResourcePath(source, 'llms.txt')).toBe(path.join(root, 'llms.txt'));
    expect(packageResourcePath(bundled, 'llms.txt')).toBe(path.join(root, 'llms.txt'));
    expect(await readPackageResource(bundled, 'llms.txt')).toBe('index body');
    expect(nodePackageResource.path(bundled, 'llms.txt')).toBe(path.join(root, 'llms.txt'));
    expect(await nodePackageResource.read(bundled, 'llms.txt')).toBe('index body');
  });

  it('degrades to empty text instead of a placeholder or a throw', async () => {
    const { bundled } = fixture();
    expect(packageResourcePath(bundled, 'README.md')).toBeUndefined();
    await expect(readPackageResource(bundled, 'README.md')).resolves.toBe('');
  });
});
