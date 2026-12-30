import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const packageDirectory = path.resolve(import.meta.dirname, '../..');
// pi packages, and the durable runtime and storage ported from pi-durable, whose surface Po keeps in step.
const SPECIFIER =
  /(?:from\s+|import\s*\(\s*)['"](@earendil-works\/[^'"]+|@agimon-ai\/po-(?:agent|persist)(?:\/[^'"]+)?)['"]/gu;
// Needs the Workers runtime; its surface is covered by the Cloudflare build instead.
const NOT_LOADABLE_IN_NODE = new Set(['@agimon-ai/po-agent/images/cloudflare']);

async function importedSpecifiers(): Promise<string[]> {
  const entries = await readdir(path.join(packageDirectory, 'src'), { withFileTypes: true, recursive: true });
  const found = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile() || !/\.[cm]?tsx?$/u.test(entry.name)) continue;
    const text = await readFile(path.join(entry.parentPath, entry.name), 'utf8');
    for (const match of text.matchAll(SPECIFIER)) found.add(match[1] as string);
  }
  return [...found].sort();
}

describe('pi surface Po depends on', () => {
  it('keeps the export names of every @earendil-works module po-core imports', async () => {
    const surface: Record<string, string[] | 'not loadable in Node'> = {};
    for (const specifier of await importedSpecifiers())
      surface[specifier] = NOT_LOADABLE_IN_NODE.has(specifier)
        ? 'not loadable in Node'
        : Object.keys(await import(specifier)).sort();
    await expect(`${JSON.stringify(surface, null, 2)}\n`).toMatchFileSnapshot(
      '../fixtures/pi-surface-baseline/exports.json',
    );
  });
});
