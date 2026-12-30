import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, it } from 'vitest';

// The packages split out of po-core sit below it: po-core depends on them, never the reverse.
const LEAF_PACKAGES = [
  'packages/core/po-contract',
  'packages/core/po-agent',
  'packages/core/po-provider',
  'packages/core/po-di',
  'packages/core/po-mesh',
  'packages/core/po-transport',
  'packages/core/po-persist',
  'packages/core/po-web-security',
  'packages/tooling/po-logsink',
];
const repoRoot = path.resolve(import.meta.dirname, '../../../../..');
const PO_CORE_SPECIFIER = /['"]@agimon-ai\/po-core(?:\/[^'"]*)?['"]/u;

it.each(LEAF_PACKAGES)('%s never depends on or imports po-core', async (relativeRoot) => {
  const root = path.join(repoRoot, relativeRoot);
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])
    expect(Object.keys((manifest[field] as Record<string, string> | undefined) ?? {})).not.toContain(
      '@agimon-ai/po-core',
    );
  const directories = relativeRoot.endsWith('/po-mesh') ? ['src', 'tests'] : ['src'];
  const entries = (
    await Promise.all(directories.map((dir) => readdir(path.join(root, dir), { withFileTypes: true, recursive: true })))
  ).flat();
  const offenders: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.[cm]?tsx?$/u.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (PO_CORE_SPECIFIER.test(await readFile(file, 'utf8'))) offenders.push(path.relative(root, file));
  }
  expect(offenders).toEqual([]);
});
