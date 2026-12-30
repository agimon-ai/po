import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../../../../..');
const TOOLING = 'packages/tooling/vibe-lint-plugin-';
const lintRoot = path.join(ROOT, 'layers/dev/po-lint');
const yaml = createRequire(path.join(lintRoot, 'package.json'))('js-yaml');

type Config = {
  plugins?: string[];
  rules?: Record<string, unknown>;
  overrides?: { rules: Record<string, unknown> }[];
};

// Read the source declarations without requiring a built Cloudflare dependency graph.
function entries(file: string, name: string): string[] {
  const source = ts.createSourceFile(file, fs.readFileSync(path.resolve(ROOT, file), 'utf8'), ts.ScriptTarget.Latest);
  function find(node: ts.Node): ts.Expression | undefined {
    if (
      (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    )
      return node.initializer;
    return ts.forEachChild(node, find);
  }
  let value = find(source);
  if (value && ts.isAsExpression(value)) value = value.expression;
  if (value && ts.isNewExpression(value)) value = value.arguments?.[0];
  const items =
    value && ts.isArrayLiteralExpression(value)
      ? value.elements
      : value && ts.isObjectLiteralExpression(value)
        ? value.properties.map((p) => p.name)
        : [];
  if (!items.length) throw new Error('Missing or empty ' + name + ' in ' + file);
  return items
    .map((item) => {
      if (!item || !ts.isStringLiteral(item)) throw new Error('Expected string literal in ' + name + ' in ' + file);
      return item.text;
    })
    .sort();
}

describe('edge ban list parity', () => {
  it.each([
    ['NODE_ONLY_PACKAGES', 'BANNED_PACKAGES'],
    ['PORTABLE_NODE', 'PORTABLE_NODE'],
    ['PLATFORM_PACKAGES', 'PLATFORM_PACKAGES'],
    ['VIRTUAL_WORKER_ALIASES', 'VIRTUAL_WORKER_ALIASES'],
  ])('keeps %s in sync with the Cloudflare edge build', (lint, build) => {
    expect(entries(TOOLING + 'po-extension/src/rules/edgePortable.ts', lint)).toEqual(
      entries('packages/cli/po-cloudflare/edgeBuild.ts', build),
    );
  });

  it('declares plugins for configured rules and overrides in every po-lint config', () => {
    const owners = new Map<string, string>();
    for (const [plugin, file] of Object.entries({
      core: path.join(lintRoot, 'src/services/coreRules/index.ts'),
      'po-core': TOOLING + 'po-core/src/index.ts',
      'po-cli': TOOLING + 'po-cli/src/index.ts',
      'po-extension': TOOLING + 'po-extension/src/rules/registry.ts',
      'po-web': TOOLING + 'po-web/src/rules/registry.ts',
    })) {
      for (const rule of entries(file, 'rules')) owners.set(rule, plugin);
    }
    const files = execFileSync(
      'git',
      ['ls-files', '-coz', '--exclude-standard', '--', 'po-lint.config.yaml', '**/po-lint.config.yaml'],
      { cwd: ROOT, encoding: 'utf8' },
    )
      .split('\0')
      .filter(Boolean);
    expect(files).toContain('po-lint.config.yaml');
    for (const file of files) {
      const config: Config = yaml.load(fs.readFileSync(path.join(ROOT, file), 'utf8'));
      const plugins = config.plugins ?? [];
      for (const { rules } of [config, ...(config.overrides ?? [])]) {
        for (const rule of Object.keys(rules ?? {})) {
          expect(plugins, file + ': ' + rule).toContain(owners.get(rule));
        }
      }
    }
  });
});
