import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));
const SPECIFIER = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/gu;

/** Bare package specifiers one emitted declaration reaches, following its relative chunk imports. */
async function declarationImports(entry: string): Promise<string[]> {
  const bare = new Set<string>();
  const seen = new Set<string>();
  const pending = [path.join(packageDirectory, entry)];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, specifier] of (await readFile(file, 'utf8')).matchAll(SPECIFIER)) {
      // Declarations name their chunk's runtime file; its types sit beside it as `.d.mts`.
      if (specifier!.startsWith('.'))
        pending.push(path.resolve(path.dirname(file), specifier!.replace(/(?:\.d)?\.m?js$|\.d\.mts$/u, '.d.mts')));
      else bare.add(specifier!);
    }
  }
  return [...bare].sort();
}

describe('po-core export ledger', () => {
  it('records every package export, its declaration imports, and runtime entry mappings', async () => {
    const manifest = JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as {
      exports: Record<string, string | { types?: string }>;
    };
    const exports: Record<string, { target: unknown; declarationImports?: string[] }> = {};
    for (const [key, target] of Object.entries(manifest.exports)) {
      const types = typeof target === 'object' ? target.types : undefined;
      exports[key] = types === undefined ? { target } : { target, declarationImports: await declarationImports(types) };
    }
    const runtimeEntries = JSON.parse(await readFile(path.join(packageDirectory, 'runtimeEntries.json'), 'utf8'));
    await expect(`${JSON.stringify({ exports, runtimeEntries }, null, 2)}\n`).toMatchFileSnapshot(
      '../fixtures/export-baseline/ledger.json',
    );
  });
});
