import fs from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

import migrations from '../../generated/migrations';

it('ships the locked CLI session removal baseline for both dialects', () => {
  const lock = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, '../../drizzle/migrations.lock.json'), 'utf8'),
  );
  const [contribution] = migrations;
  expect(lock).toMatchObject({ ownerPackage: '@agimon-ai/po-cli', prefix: contribution.prefix });
  for (const dialect of ['sqlite', 'postgres'] as const) {
    expect(lock.revisions[dialect]).toMatchObject(
      contribution.migrations[dialect].map(({ checksum }) => ({ checksum })),
    );
  }
});
