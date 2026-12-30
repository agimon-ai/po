import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const packageDirectory = path.resolve(import.meta.dirname, '../..');
const run = promisify(execFile);

/** Entries that cannot load in a bare process: JSON locales. */
const NOT_IMPORTABLE = new Set(['./locales/vi.json', './locales/zh-CN.json']);

describe('po-core export names', () => {
  // Moving code into po-provider, po-transport or po-persist must leave every runtime name in place.
  it('keeps every runtime export name of every entry', { timeout: 300_000 }, async () => {
    const manifest = JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as {
      exports: Record<string, unknown>;
    };
    const specifiers = Object.keys(manifest.exports)
      .filter((entry) => entry !== './package.json' && !NOT_IMPORTABLE.has(entry))
      .map((entry) => `@agimon-ai/po-core${entry.slice(1)}`);
    const probe = `
      const names = {};
      for (const specifier of ${JSON.stringify(specifiers)})
        names[specifier] = Object.keys(await import(specifier)).filter((name) => name !== 'default').sort();
      console.log(JSON.stringify(names));`;
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: packageDirectory,
      maxBuffer: 16 * 1024 * 1024,
    });
    const names = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, string[]>;
    await expect(`${JSON.stringify(names, null, 2)}\n`).toMatchFileSnapshot(
      '../fixtures/export-baseline/exportNames.json',
    );
  });
});
