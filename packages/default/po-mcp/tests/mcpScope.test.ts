import { win32 } from 'node:path';

import type { Path } from 'effect';
import { expect, it } from 'vitest';

import { userMcpFilePaths } from '../src/services/mcpHubApi/http';
import { repositoryMcpScope, scopeDigest } from '../src/services/mcpScope';
import { repositoryMcpScope as edgeRepositoryMcpScope } from '../src/services/mcpScope/index.edge';
import { configFiles, path } from './hostPath';

const windows: Path.Path = { ...path, join: win32.join, resolve: win32.resolve, sep: win32.sep };

it('uses the injected Windows dialect for missing repository scope and host configuration paths', async () => {
  const root = 'C:/po-missing-' + crypto.randomUUID() + '/work/../repo';
  const expected = 'repository:' + scopeDigest(win32.resolve(root));
  await expect(repositoryMcpScope(root, windows, configFiles)).resolves.toBe(expected);
  await expect(edgeRepositoryMcpScope(root, windows, configFiles)).resolves.toBe(expected);
  expect(userMcpFilePaths(root, {}, windows)?.config).toBe(win32.join(root, '.po', 'mcp.json'));
});
