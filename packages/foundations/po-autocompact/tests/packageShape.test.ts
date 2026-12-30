import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

interface PackageManifest {
  name?: string;
  version?: string;
  private?: boolean;
  type?: string;
  files?: string[];
  exports?: Record<string, unknown>;
  devDependencies?: Record<string, string>;
}

/** Release bumps rewrite the manifest version, so assert its shape rather than a fixed value. */
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as PackageManifest;

function readConfig(name: string): string {
  return fs.readFileSync(path.join(packageRoot, name), 'utf8');
}

describe('@agimon-ai/po-autocompact package shape', () => {
  it('keeps the publishable package identity and publishes the built package and Help resources', () => {
    expect(packageJson).toMatchObject({
      name: '@agimon-ai/po-autocompact',
      version: expect.stringMatching(SEMVER_PATTERN),
      type: 'module',
    });
    expect(packageJson.private).toBeUndefined();
    expect(packageJson.files).toEqual([
      'dist',
      'locales',
      'llms.txt',
      'src/prompts',
      '!dist/**/*.{js,mjs,cjs,ts,mts,cts,css}.map',
    ]);
    expect(packageJson.files?.filter((entry) => entry.startsWith('src/'))).toEqual(['src/prompts']);
    expect(readConfig('llms.txt')).toContain('./src/prompts/help-how-to-autocompact/SKILL.md');
    expect(packageJson.files?.some((entry) => /^(tests|coverage|\.env)/u.test(entry))).toBe(false);
  });

  it('uses local package tooling instead of rig-backed configuration', () => {
    const dependencyNames = Object.keys(packageJson.devDependencies ?? {});
    expect(dependencyNames.filter((name) => name.startsWith('@agimonai/rig-'))).toEqual([]);
    for (const config of ['tsconfig.json', 'tsdown.config.ts', 'vitest.config.ts', 'po-lint.config.yaml']) {
      expect(readConfig(config), config).not.toContain('@agimonai/rig-');
    }
  });

  it('declares ESM, CJS, and declaration build entries for the public exports only', () => {
    const config = readConfig('tsdown.config.ts');
    expect(config).toContain("import { poExtension } from '@agimon-ai/po-build/tsdown'");
    expect(config).toContain('defineConfig(poExtension())');
    expect(config).not.toContain('src/adapters/');
  });

  it('summarizes through the session provider instead of a separate thread', () => {
    const adapter = readConfig('src/services/nativeAutocompact/index.ts');

    expect(adapter).toContain('execution.textCompletion!.summarize!');
    expect(adapter).not.toContain('node:worker_threads');
  });

  it('keeps public exports closed to the built entry points', () => {
    const exportsMap = packageJson.exports ?? {};
    expect(Object.keys(exportsMap)).not.toContain('./*');
    for (const [subpath, target] of Object.entries(exportsMap)) {
      if (typeof target === 'string') {
        expect(
          target === './package.json' || target.startsWith('./dist/') || target.startsWith('./locales/'),
          subpath,
        ).toBe(true);
        continue;
      }
      const conditions = Object.keys(target as Record<string, string>);
      const clientBundle = subpath === './extensions/web' || subpath === './extensions/native';
      expect(conditions, subpath).toEqual(clientBundle ? ['import'] : ['types', 'import', 'require']);
    }
    expect(exportsMap['.']).toMatchObject({ import: './dist/index.mjs', require: './dist/index.cjs' });
    expect(exportsMap['./extensions/pi']).toBeUndefined();
    expect(packageJson).not.toHaveProperty('pi');
    expect(exportsMap['./extensions/server']).toMatchObject({ import: './dist/extensions/server.mjs' });
    expect(Object.keys(exportsMap).some((subpath) => subpath.includes('adapters'))).toBe(false);
  });
});
