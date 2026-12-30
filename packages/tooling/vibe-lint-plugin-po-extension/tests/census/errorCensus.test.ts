import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runErrorCensus } from './errorCensus.js';

const tempDirs: string[] = [];

function createRepoFixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-error-census-'));
  tempDirs.push(dir);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('error census', () => {
  it('classifies effect, vanilla, and subclass errors across packages, layers, and nested internal/apps', () => {
    const repo = createRepoFixture({
      'packages/core/po-a/package.json': JSON.stringify({ name: '@agimon-ai/po-a' }),
      'packages/core/po-a/src/dataTypes/errors.ts': [
        "import { Data } from 'effect';",
        "export class GoodError extends Data.TaggedError('GoodError')<{}> {}",
        'export class LegacyError extends Error {}',
        'export class SubLegacyError extends LegacyError {}',
      ].join('\n'),
      'packages/core/po-a/src/services/run/index.ts': [
        "import { PoProtocolError } from '@agimon-ai/po-contract';",
        'export class OutsideSubError extends PoProtocolError {}',
      ].join('\n'),
      'packages/core/po-a/src/dataTypes/ignored.test.ts': 'export class TestOnlyError extends Error {}',
      'packages/core/po-a/src/fixtures/sample.ts': 'export class FixtureError extends Error {}',
      'packages/core/po-a/src/ui/demo.stories.tsx': 'export class StoryError extends Error {}',
      'layers/feature/po-b/package.json': JSON.stringify({ name: '@agimon-ai/po-b' }),
      'layers/feature/po-b/src/dataTypes/b.ts':
        "import { Schema } from 'effect'; export class SchemaErr extends Schema.TaggedError<SchemaErr>()('SchemaErr', {}) {}",
      'layers/feature/po-b/src/dataTypes/cross.ts': [
        "import { GoodError } from '@agimon-ai/po-a/errors';",
        'export class CrossPackageEffectError extends GoodError {}',
      ].join('\n'),
      'internal/apps/cloud/package.json': JSON.stringify({ name: '@agimon-ai/po-cloud' }),
      'internal/apps/cloud/src/errors.ts': 'export class CloudError extends globalThis.TypeError {}',
      'internal/apps/cloud/packages/po-cloud-billing/package.json': JSON.stringify({
        name: '@agimon-ai/po-cloud-billing',
      }),
      'internal/apps/cloud/packages/po-cloud-billing/src/billing.ts':
        "import { Data } from 'effect'; export class BillingFailure extends Data.TaggedError('BillingFailure')<{}> {}",
    });

    const report = runErrorCensus(repo);
    expect(report.totals).toEqual({
      effect: 4,
      vanilla: 2,
      subclass: 2,
      outside: 3,
    });
    expect(report.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pkg: '@agimon-ai/po-b',
          class: 'CrossPackageEffectError',
          kind: 'effect',
          outsideDataTypes: false,
        }),
        expect.objectContaining({
          pkg: '@agimon-ai/po-a',
          class: 'GoodError',
          kind: 'effect',
          outsideDataTypes: false,
        }),
        expect.objectContaining({
          pkg: '@agimon-ai/po-a',
          class: 'LegacyError',
          kind: 'vanilla',
          outsideDataTypes: false,
        }),
        expect.objectContaining({
          pkg: '@agimon-ai/po-a',
          class: 'SubLegacyError',
          kind: 'subclass',
          outsideDataTypes: false,
        }),
        expect.objectContaining({
          pkg: '@agimon-ai/po-a',
          class: 'OutsideSubError',
          kind: 'subclass',
          outsideDataTypes: true,
        }),
        expect.objectContaining({
          pkg: '@agimon-ai/po-b',
          class: 'SchemaErr',
          kind: 'effect',
          outsideDataTypes: false,
        }),
        expect.objectContaining({
          pkg: '@agimon-ai/po-cloud',
          class: 'CloudError',
          kind: 'vanilla',
          outsideDataTypes: true,
        }),
        expect.objectContaining({
          pkg: '@agimon-ai/po-cloud-billing',
          class: 'BillingFailure',
          kind: 'effect',
          outsideDataTypes: true,
        }),
      ]),
    );
  });

  const censusOut = process.env.PO_ERROR_CENSUS_OUT;
  it.skipIf(!censusOut)(
    'writes the real-repo error census when PO_ERROR_CENSUS_OUT is set',
    () => {
      const repoRoot = path.resolve(import.meta.dirname, '../../../../..');
      const report = runErrorCensus(repoRoot);
      const outPath = path.resolve(censusOut ?? '');
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
      expect(fs.existsSync(outPath)).toBe(true);
    },
    120_000,
  );
});
