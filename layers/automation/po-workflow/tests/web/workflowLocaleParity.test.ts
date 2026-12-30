import { readFileSync, readdirSync } from 'node:fs';

import { expect, it } from 'vitest';

function readCatalog(locale: 'vi' | 'zh-CN') {
  return JSON.parse(readFileSync(new URL('../../locales/' + locale + '.json', import.meta.url), 'utf8')) as Record<
    string,
    string
  >;
}

it('translates workflow UI calls in both catalogs, including interpolation parameters', () => {
  const root = new URL('../../src/extensions/workspaces/sessions/(frontend)/', import.meta.url);
  const catalogs = [readCatalog('vi'), readCatalog('zh-CN')];
  const keys = new Set<string>();
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/u.test(file) || file.includes('.stories.')) continue;
    const text = readFileSync(new URL(file, root), 'utf8');
    for (const match of text.matchAll(/\bt\(\s*['"](workflow\.[^'"]+)['"]/gu)) keys.add(match[1]!);
  }
  expect(keys.has('workflow.ui.recoverySent')).toBe(true);
  for (const key of keys) {
    const values = catalogs.map((catalog) => catalog[key]);
    for (const value of values) expect(value, key).toBeTruthy();
    const params = values.map((value) => Array.from(value!.matchAll(/\{(\w+)\}/gu), (match) => match[1]).sort());
    expect(params[0], key).toEqual(params[1]);
  }
});
