import { describe, expect, it } from 'vitest';

import { createBundlePackageResource, EMPTY_PACKAGE_RESOURCE } from '../../src/services/packageResource';

describe('packageResource (portable)', () => {
  it('resolves bundle:// URLs against the in-memory bundle map and rejects traversal', async () => {
    const resources = createBundlePackageResource({
      '/bundle/po-task/src/prompts/codemode-how-to-task/SKILL.md': '# Task skill',
      '/bundle/other/secret.md': 'secret',
    });
    const moduleUrl = 'bundle:///po-task/dist/extensions/server.mjs';
    expect(resources.path(moduleUrl, 'src/prompts/codemode-how-to-task/SKILL.md')).toBe(
      '/bundle/po-task/src/prompts/codemode-how-to-task/SKILL.md',
    );
    await expect(resources.read(moduleUrl, 'src/prompts/codemode-how-to-task/SKILL.md')).resolves.toBe('# Task skill');
    expect(resources.path(moduleUrl, '../other/secret.md')).toBeUndefined();
    await expect(resources.read(moduleUrl, '../other/secret.md')).resolves.toBe('');
    expect(resources.path('file:///tmp/po-task/index.mjs', 'llms.txt')).toBeUndefined();
    expect(resources.path('', 'llms.txt')).toBeUndefined();
  });

  it('degrades EMPTY_PACKAGE_RESOURCE to undefined and empty text', async () => {
    expect(EMPTY_PACKAGE_RESOURCE.path('bundle:///po-task/index.mjs', 'llms.txt')).toBeUndefined();
    await expect(EMPTY_PACKAGE_RESOURCE.read('bundle:///po-task/index.mjs', 'llms.txt')).resolves.toBe('');
  });
});
