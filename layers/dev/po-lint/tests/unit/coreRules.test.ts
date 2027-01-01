import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFileNamingConvention } from '../../src/services/coreRules/fileNaming';
import { createNoAnyType } from '../../src/services/coreRules/typeStandards';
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

describe('no-any-type decided from syntax', () => {
  const rule = () => createNoAnyType(createNodePlatform().env(root));
  async function checkAny(content: string, name = 'sample.ts') {
    const file = path.join(root, name);
    fs.writeFileSync(file, content);
    return rule().check!(file, root);
  }

  it('runs in preflight so the review model is never asked', () => {
    expect(rule().preflight).toBe(true);
  });

  it.each([
    'function parse(input: any): void {}',
    'const data: any = load();',
    'const data = load() as any;',
    'const data: Record<string, any> = {};',
    'expect(result as any).toEqual(expect.any(Number));',
  ])('reports explicit any: %s', async (content) => {
    expect(await checkAny(content)).toContain('on line 1.');
  });

  it.each([
    'const props = element.props as Record<string, unknown>;',
    'function parse(input: unknown): void {}',
    'expect(result).toEqual(expect.any(Number));',
    '// takes any value\n/* as any */\n/** @param {any} input */\nfunction parse(input: unknown): void {}',
    "const text = 'value as any';",
    'const text = `value: any`;',
  ])('accepts code without the any type: %s', async (content) => {
    expect(await checkAny(content)).toBeNull();
  });

  it('lists each offending line once', async () => {
    expect(await checkAny('let a: any, b: any;\nlet c: unknown;\nlet d: any;')).toContain('on line 1, 3.');
  });

  it('reads tsx and skips files that are not TypeScript or do not exist', async () => {
    expect(await checkAny('const view = <p>{value as any}</p>;', 'View.tsx')).toContain('on line 1.');
    expect(await checkAny('const data: any = 1;', 'notes.md')).toBeNull();
    expect(await rule().check!(path.join(root, 'missing.ts'), root)).toBeNull();
  });
});
