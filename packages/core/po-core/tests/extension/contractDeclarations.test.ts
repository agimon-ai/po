import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

const dist = fileURLToPath(new URL('../../dist', import.meta.url));

it('publishes no Chord types: contract types come from @agimon-ai/po-contract', async () => {
  const declarations = (await readdir(dist, { recursive: true })).filter((file) => /\.d\.[cm]?ts$/u.test(file));
  expect(declarations.length).toBeGreaterThan(0);
  const leaks: string[] = [];
  for (const file of declarations) {
    const text = await readFile(path.join(dist, file), 'utf8');
    for (const [, specifier] of text.matchAll(/['"](@earendil-works\/chord(?:\/[^'"]*)?)['"]/gu))
      leaks.push(`${file}: ${specifier}`);
  }
  expect(leaks).toEqual([]);
});
