import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ModuleLoader } from '@agimon-ai/po-contract';
import { createNodePlatformBaseLayer } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { packagedVersion } from '../../src/adapters/packageVersion';

const moduleLoaderOption = await Effect.runPromise(
  Effect.serviceOption(ModuleLoader).pipe(Effect.provide(createNodePlatformBaseLayer())),
);
if (moduleLoaderOption._tag !== 'Some') throw new Error('Missing ModuleLoader');
const moduleLoader = moduleLoaderOption.value;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function root(contents?: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-version-'));
  roots.push(directory);
  if (contents !== undefined) fs.writeFileSync(path.join(directory, 'package.json'), contents);
  return directory;
}

describe('packaged web version', () => {
  it('reads the selected package manifest', () => {
    expect(packagedVersion({ PO_WEB_PACKAGE_ROOT: root('{"version":"2.3.4"}') }, path, moduleLoader)).toBe('2.3.4');
  });

  it('reports an unknown version for missing, malformed, and non-string values', () => {
    for (const contents of [undefined, 'invalid json', '{"version":42}']) {
      expect(packagedVersion({ PO_WEB_PACKAGE_ROOT: root(contents) }, path, moduleLoader)).toBe('unknown');
    }
  });

  it('uses the installed package when the override is absent or empty', () => {
    expect(packagedVersion({}, path, moduleLoader)).toMatch(/^\d+\.\d+\.\d+/);
    expect(packagedVersion({ PO_WEB_PACKAGE_ROOT: '' }, path, moduleLoader)).toBe(
      packagedVersion({}, path, moduleLoader),
    );
  });
});
