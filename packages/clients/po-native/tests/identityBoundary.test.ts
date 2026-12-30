import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, it } from 'vitest';

const root = new URL('../src/', import.meta.url);
const sources = readdirSync(root, { recursive: true })
  .filter((path) => /\.tsx?$/u.test(String(path)))
  .map((path) => ({ path: String(path), text: readFileSync(join(root.pathname, String(path)), 'utf8') }));
const importsOf = (pattern: RegExp) =>
  sources.flatMap(({ path, text }) => [...text.matchAll(pattern)].map((match) => `${path} ${match[1]}`));

it('imports identity only through its public subpaths, and its bundled plugin only at the app composition root', () => {
  const imports = importsOf(/(?:from\s+|import\s*\()['"](@agimon-ai\/po-identity[^'"]*)['"]/gu);
  expect(new Set(imports.map((entry) => entry.split(' ')[1]))).toEqual(
    new Set([
      '@agimon-ai/po-identity/account',
      '@agimon-ai/po-identity/phone',
      '@agimon-ai/po-identity/team',
      '@agimon-ai/po-identity/extensions/native',
    ]),
  );
  expect(imports.filter((entry) => entry.endsWith(' @agimon-ai/po-identity/extensions/native'))).toEqual([
    join('app', 'bundledPlugins.ts') + ' @agimon-ai/po-identity/extensions/native',
  ]);
});

it('never builds a Better Auth client: po-identity owns sign-in', () => {
  expect(importsOf(/(?:from\s+|import\s*\()['"]((?:@better-auth\/[^'"]+)|(?:better-auth(?:\/[^'"]*)?))['"]/gu)).toEqual(
    [],
  );
});
