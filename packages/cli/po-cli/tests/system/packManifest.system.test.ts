import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { PACKAGE_MATRIX, packageRootFor } from './packageMatrix';
import { type PackageManifest, packageRootIsInRepository } from './packHelpers';

const REQUIRED_PO_PACKAGE_KEYWORDS = ['ai', 'coding-agent', 'developer-tools', 'po'];
const PACKAGE_COMPATIBILITY_BASELINE = JSON.parse(
  fs.readFileSync(new URL('../fixtures/packageCompatibility.json', import.meta.url), 'utf8'),
) as Record<
  string,
  { exports: Record<string, string>; exportTargets: unknown; bin: Record<string, string>; migrationPrefixes?: string[] }
>;
const EXPORT_CONDITION_CODES: Readonly<Record<string, string>> = {
  types: 't',
  import: 'i',
  require: 'r',
  default: 'd',
};

function exportConditions(exportsValue: unknown): Record<string, string> {
  if (!exportsValue || typeof exportsValue !== 'object' || Array.isArray(exportsValue)) return {};
  return Object.fromEntries(
    Object.entries(exportsValue).map(([subpath, target]) => [
      subpath,
      typeof target === 'string'
        ? 'esm'
        : Object.keys(target as Record<string, unknown>)
            .map((condition) => EXPORT_CONDITION_CODES[condition] ?? condition)
            .join(''),
    ]),
  );
}

describe.each(PACKAGE_MATRIX)('$name source manifest', (entry) => {
  const root = packageRootFor(entry.name);
  const manifest: PackageManifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  it('declares a public package in the expected workspace directory', () => {
    expect(packageRootIsInRepository(entry.name)).toBe(true);
    expect(path.basename(root)).toBe(path.basename(entry.relativeDirectory));
    expect(manifest.name).toBe(entry.name);
    expect(manifest.private).toBeUndefined();
    expect(manifest.keywords).toEqual(expect.arrayContaining(REQUIRED_PO_PACKAGE_KEYWORDS));
  });

  it('matches the frozen export targets and condition order', () => {
    const baseline = PACKAGE_COMPATIBILITY_BASELINE[entry.name];
    if (!baseline) throw new Error('Missing compatibility baseline for ' + entry.name);
    expect(exportConditions(manifest.exports)).toEqual(baseline.exports);
    expect(manifest.exports ?? {}).toEqual(baseline.exportTargets);
  });

  it('matches the frozen executable map', () => {
    expect(manifest.bin ?? {}).toEqual(PACKAGE_COMPATIBILITY_BASELINE[entry.name]?.bin);
  });
});
