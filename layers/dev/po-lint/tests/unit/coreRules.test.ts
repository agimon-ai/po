import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFileNamingConvention } from '../../src/services/coreRules/fileNaming';
import { testPath } from '../testPath';

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-vibe-naming-')));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

async function check(name: string, content?: string) {
  const file = path.join(root, name);
  if (content !== undefined) fs.writeFileSync(file, content);
  return createFileNamingConvention(createNodePlatform().env(root), testPath).check!(file, root);
}

describe('core file naming with injected filesystem', () => {
  it.each([
    'camelCase.ts',
    'camelCase.extra.ts',
    'not-source.yaml',
    'not-source.yaml.liquid',
    '[id].tsx',
    '[...slug].tsx',
    '_layout.tsx',
    '+not-found.tsx',
    'Component.tsx',
    'Component.jsx',
    'Service.test.ts',
    'Service.spec.ts',
    'Service.stories.ts',
    'Service.d.ts',
    'camelCase.ts.liquid',
  ])('accepts source, companion, router, and generated path %s', async (name) => {
    expect(await check(name)).toBeNull();
  });

  it.each(['bad-name.ts', 'snake_case.ts', 'camelCase.bad-segment.ts', 'Component.bad_name.tsx'])(
    'rejects malformed name %s',
    async (name) => {
      expect(await check(name)).toContain('must use camelCase');
    },
  );

  it.each([
    'export class Service {}',
    'export interface Service {}',
    'export type Service = string;',
    'export enum Service { First }',
    'export function Service() {}',
    'export const Service = 1;',
    'const original = 1; export { original as Service };',
  ])('accepts a matching public symbol: %s', async (content) => {
    expect(await check('Service.ts', content)).toBeNull();
  });

  it.each([
    'class Service {}',
    'export class Other {}',
    'export default function() {}',
    'export const { Service } = { Service: 1 };',
    "export * from './other';",
    "import { Service } from './other';",
  ])('does not treat unrelated or unexported declarations as a match: %s', async (content) => {
    expect(await check('Service.ts', content)).toContain('exports no symbol named "Service"');
  });

  it('reports a missing PascalCase source instead of assuming it exports the symbol', async () => {
    expect(await check('Missing.ts')).toContain('exports no symbol named "Missing"');
  });

  it('checks template source content using the generated source path', async () => {
    fs.writeFileSync(path.join(root, 'Service.ts'), 'export class Service {}');
    expect(await check('Service.ts.liquid')).toBeNull();
  });
});
