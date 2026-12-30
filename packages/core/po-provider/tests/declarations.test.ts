import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

import { describe, expect, it } from 'vitest';

const DIST = join(import.meta.dirname, '../dist');
const SPECIFIER = /\bfrom\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/gu;
const FORBIDDEN = /^(?:@earendil-works\/(?:pi-|chord)|node:sqlite|better-sqlite3)/u;

/** Every declaration file the root entry reaches through relative imports; ./piRuntime and ./wire may name Pi. */
function rootClosure(): string[] {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
      const specifier = match[1] ?? match[2];
      if (!specifier?.startsWith('.')) continue;
      const base = normalize(join(dirname(file), specifier.replace(/\.m?js$/u, '')));
      const target = [`${base}.d.mts`, join(base, 'index.d.mts')].find((candidate) => existsSync(candidate));
      if (target) visit(target);
    }
  };
  visit(join(DIST, 'index.d.mts'));
  return [...seen];
}

describe('po-provider root declarations', () => {
  it('name no Pi, Chord or SQLite specifier', () => {
    const files = rootClosure();
    expect(files.length).toBeGreaterThan(1);
    const found = files.flatMap((file) =>
      Array.from(readFileSync(file, 'utf8').matchAll(SPECIFIER), (match) => match[1] ?? match[2])
        .filter((specifier) => specifier !== undefined && FORBIDDEN.test(specifier))
        .map((specifier) => `${file}: ${specifier}`),
    );
    expect(found).toEqual([]);
  });

  it('let ./piRuntime name Pi, so the check above can fail', () => {
    expect(readFileSync(join(DIST, 'services/sharedModelProviders/index.d.mts'), 'utf8')).toContain(
      '@earendil-works/pi-',
    );
  });
});
