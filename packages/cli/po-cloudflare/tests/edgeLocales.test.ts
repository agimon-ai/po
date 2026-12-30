import { expect, it, vi } from 'vitest';

import { edgeLocales, edgePackageEntries } from '../src/composition/serverPackages';

const aggregate = vi.hoisted(() => vi.fn(async (roots: string[]) => ({ roots })));
vi.mock('@agimon-ai/po-core/locale', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/locale')>()),
  aggregateLocale: aggregate,
}));
const names = vi.hoisted(() => Array.from({ length: 34 }, (_, i) => 'pkg' + i));
const loadTables = vi.hoisted(() => vi.fn());
vi.mock('virtual:po-server-packages', () => ({
  default: Object.fromEntries(names.map((name) => [name, () => undefined])),
  contentRevisions: {},
  localePacks: { pkg0: 'vi' },
}));
vi.mock('virtual:po-package-locales', () => {
  loadTables();
  return { packageLocales: Object.fromEntries(names.map((name) => [name, {}])) };
});

it('caches 32 selections by package set, refreshes hits and detaches responses', async () => {
  const entries = edgePackageEntries();
  const select = (index: number) => [entries[0]!, entries[index]!];
  expect(await edgeLocales([entries[1]!])).toEqual({});
  expect(loadTables).not.toHaveBeenCalled();
  const first = await edgeLocales(select(1));
  expect(loadTables).toHaveBeenCalledTimes(1);
  Object.assign(first.vi, { private: true });
  for (let i = 2; i <= 32; i++) await edgeLocales(select(i));
  expect(await edgeLocales(select(1).reverse())).toEqual({ vi: { roots: ['pkg0', 'pkg1'] } });
  await edgeLocales(select(33));
  await edgeLocales(select(1));
  expect(aggregate).toHaveBeenCalledTimes(33);
  await edgeLocales(select(2));
  expect(aggregate).toHaveBeenCalledTimes(34);
});
