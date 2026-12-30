import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

import migrations from '../../generated/migrations';
it('ships the locked baseline for both dialects', () => {
  const lock = JSON.parse(readFileSync(new URL('../../drizzle/migrations.lock.json', import.meta.url), 'utf8'));
  const [bundle] = migrations;
  expect(bundle.prefix).toBe(lock.prefix);
  expect(bundle.ownerPackage).toBe(lock.ownerPackage);
  for (const dialect of ['sqlite', 'postgres'] as const) {
    expect(bundle.migrations[dialect].map((step) => step.version)).toEqual([1]);
    expect(bundle.migrations[dialect].map((step) => step.checksum)).toEqual(
      lock.revisions[dialect].map((entry: { checksum: string }) => entry.checksum),
    );
  }
});
