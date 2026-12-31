import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { BoundaryResolver } from '../../src/services/boundaryResolver';
import { ConfigLoader } from '../../src/services/configLoader';
import { ConfigLoader as EdgeConfigLoader } from '../../src/services/configLoader/index.edge';
import { ConfigMerger } from '../../src/services/configMerger';
import { createLintCore } from '../../src/services/lintCore';
import { PluginResolver } from '../../src/services/pluginResolver';
import { PreflightChecker } from '../../src/services/preflightChecker';
import { ruleOptionsFingerprint } from '../../src/services/ruleIdentity';
import { RuleResolver } from '../../src/services/ruleResolver';
import type { ResolvedConfig, VibeLintPlugin } from '../../src/types/vibeLint';
import { testModuleLoader, testPath } from '../testPath';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-vibe-config-')));
  directories.push(root);
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  fs.mkdirSync(repo);
  fs.mkdirSync(home);
  const admitted = createNodePlatform().env(root);
  const loader = new ConfigLoader(
    admitted,
    new PluginResolver(admitted, testPath, testModuleLoader),
    new ConfigMerger(),
    {
      path: testPath,
      workspaceRoot: repo,
      homeDirectory: home,
    },
  );
  const write = (relative: string, content: string) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  return { root, repo, home, admitted, loader, write };
}

function config(plugin: VibeLintPlugin): ResolvedConfig {
  return {
    configRoot: '/repo',
    rules: new Map([['test', 'warn']]),
    overrides: [],
    boundaries: [{ name: 'all', pattern: '**' }],
    ignore: [],
    plugins: [plugin],
  };
}

it('refuses to load executable lint configuration on edge', async () => {
  const { repo, home, admitted } = fixture();
  const loader = new EdgeConfigLoader(
    admitted,
    new PluginResolver(admitted, testPath, testModuleLoader),
    new ConfigMerger(),
    {
      path: testPath,
      workspaceRoot: repo,
      homeDirectory: home,
    },
  );
  await expect(loader.load(path.join(repo, 'a.ts'))).rejects.toThrow('unsupported');
});

describe('config and deterministic port', () => {
  it('merges home, shared, private and nested settings, and ignores CLI providers', async () => {
    const { repo, loader, write } = fixture();
    write('home/.po-lint/config.yaml', 'plugins: [core]\nrules: { no-any-type: warn }\n');
    write(
      'repo/po-lint.config.yaml',
      'root: true\nplugins: [core]\nrules: { no-any-type: error }\nllm: { providers: [{tool: script}] }\n',
    );
    write('repo/.po-lint/config.yaml', 'rules: { no-any-type: off }\n');
    write('repo/project/po-lint.config.yaml', 'rules: { no-any-type: warn }\n');
    write('repo/project/src/a.ts', '');
    const result = await loader.load(path.join(repo, 'project/src/a.ts'));
    expect(result.rules.get('no-any-type')).toBe('warn');
    expect(result.configRoot).toBe(path.join(repo, 'project'));
    expect(result).not.toHaveProperty('llm');
  });

  it('matches inherited overrides in their declaring directories and preserves last-match precedence', async () => {
    const { repo, loader, write } = fixture();
    write(
      'repo/po-lint.config.yaml',
      `
plugins: [core]
overrides:
  - files: ['packages/core/*/src/**']
    rules: { no-any-type: error }
`,
    );
    write(
      'repo/packages/core/demo/po-lint.config.yaml',
      `
overrides:
  - files: ['src/legacy/**']
    rules: { no-any-type: off }
`,
    );
    const file = path.join(repo, 'packages/core/demo/src/index.ts');
    const config = await loader.load(file);
    expect(config.configRoot).toBe(path.join(repo, 'packages/core/demo'));
    const resolver = new RuleResolver(testPath);
    expect(resolver.resolve(file, config).get('no-any-type')?.severity).toBe('error');
    expect(resolver.resolve('src/index.ts', config).get('no-any-type')?.severity).toBe('error');
    expect(resolver.resolve('src/legacy/index.ts', config).has('no-any-type')).toBe(false);
    expect(resolver.resolve('tests/example.ts', config).has('no-any-type')).toBe(false);
    const checker = new PreflightChecker(testPath, new BoundaryResolver(testPath));
    const diagnostics = await checker.check(file, config);
    expect(diagnostics.some((diagnostic) => diagnostic.ruleId === 'lint/coverage')).toBe(false);
  });

  it('reads po-lint config names and ignores legacy vibe-lint config names', async () => {
    const { repo, loader, write } = fixture();
    write('home/.vibe-lint/config.yaml', 'plugins: [core]\nrules: { no-any-type: error }\n');
    write('home/.po-lint/config.yaml', 'plugins: [core]\nrules: { no-any-type: warn }\n');
    write('repo/a.ts', '');
    expect((await loader.load(path.join(repo, 'a.ts'))).rules.get('no-any-type')).toBe('warn');
    loader.invalidate();
    write('repo/vibe-lint.config.yaml', 'plugins: [core]\nrules: { no-any-type: off }\n');
    write('repo/po-lint.config.yaml', 'plugins: [core]\nrules: { no-any-type: error }\n');
    write('repo/legacy/vibe-lint.config.yaml', 'rules: { no-any-type: warn }\n');
    write('repo/legacy/b.ts', '');
    expect((await loader.load(path.join(repo, 'a.ts'))).rules.get('no-any-type')).toBe('error');
    expect((await loader.load(path.join(repo, 'legacy/b.ts'))).rules.get('no-any-type')).toBe('error');
  });

  it('loads each config once until explicit invalidation', async () => {
    const { repo, loader, write } = fixture();
    write('repo/po-lint.config.yaml', 'plugins: [core]\nrules: { no-any-type: warn }\n');
    const file = path.join(repo, 'src/a.ts');
    expect((await loader.load(file)).rules.get('no-any-type')).toBe('warn');
    write('repo/po-lint.config.yaml', 'plugins: [core]\nrules: { no-any-type: error }\n');
    expect((await loader.load(file)).rules.get('no-any-type')).toBe('warn');
    loader.invalidate();
    expect((await loader.load(file)).rules.get('no-any-type')).toBe('error');
  });

  it('does not discover config above the admitted workspace or accept escaping paths', async () => {
    const { root, repo, loader, write } = fixture();
    write('po-lint.config.yaml', 'plugins: [core]\nrules: { no-any-type: error }\n');
    await expect(loader.load(path.join(repo, 'a.ts'))).rejects.toThrow('No po-lint.config.yaml');
    await expect(loader.load(path.join(root, 'outside.ts'))).rejects.toThrow('outside');
  });

  it('keeps preset defaults behind explicit boundaries and normalizes option keys', () => {
    const plugin: VibeLintPlugin = {
      name: 'test',
      rules: {},
      configs: {
        recommended: { rules: { custom: ['error', { z: 1, a: 2 }] }, boundaries: [{ name: 'preset', pattern: '**' }] },
      },
    };
    const result = new ConfigMerger().merge(
      [
        {
          directory: '/repo',
          config: {
            extends: ['test/recommended'],
            rules: { custom: 'warn' },
            boundaries: [{ name: 'explicit', pattern: 'src/**' }],
          },
        },
      ],
      [plugin],
      '/repo',
    );
    expect(result.boundaries.map((boundary) => boundary.name)).toEqual(['explicit', 'preset']);
    expect(result.rules.get('custom')).toBe('warn');
    expect(ruleOptionsFingerprint(result.ruleOptions?.get('custom'))).toBe('{"a":2,"z":1}');
  });

  it('loads Node plugins relative to every complete resolution context', async () => {
    const { root, admitted, write } = fixture();
    for (const [folder, marker] of [
      ['one', 'first'],
      ['two', 'second'],
    ]) {
      write(
        `${folder}/node_modules/@test/plugin/package.json`,
        '{"name":"@test/plugin","type":"module","exports":"./index.js"}',
      );
      write(`${folder}/node_modules/@test/plugin/index.js`, `export default { name: '${marker}', rules: {} };`);
    }
    const resolver = new PluginResolver(admitted, testPath, testModuleLoader);
    const [first] = await resolver.resolve(['@test/plugin'], [path.join(root, 'one')]);
    const [same] = await resolver.resolve(['@test/plugin'], [path.join(root, 'none'), path.join(root, 'one')]);
    expect(same).toBe(first);
    expect((await resolver.resolve(['@test/plugin'], [path.join(root, 'none'), path.join(root, 'one')]))[0]?.name).toBe(
      'first',
    );
    expect((await resolver.resolve(['@test/plugin'], [path.join(root, 'none'), path.join(root, 'two')]))[0]?.name).toBe(
      'second',
    );
  });

  it('resolves explicit scoped rig refs and their local plugins', async () => {
    const { repo, loader, write } = fixture();
    const rig = 'repo/node_modules/@other.scope-2/lint-config';
    write(
      `${rig}/package.json`,
      '{"name":"@other.scope-2/lint-config","exports":{"./configs/demo":"./configs/demo.yaml"}}',
    );
    write(`${rig}/configs/demo.yaml`, "plugins: ['@test/rig-plugin']\nrules: { no-any-type: warn }\n");
    write(
      `${rig}/node_modules/@test/rig-plugin/package.json`,
      '{"name":"@test/rig-plugin","type":"module","exports":"./index.js"}',
    );
    write(`${rig}/node_modules/@test/rig-plugin/index.js`, "export default { name: 'rig-plugin', rules: {} };");
    write('repo/po-lint.config.yaml', 'extends: ["@other.scope-2/lint-config/configs/demo"]\n');
    const loaded = await loader.load(path.join(repo, 'project/a.ts'));
    expect(loaded.rules.get('no-any-type')).toBe('warn');
    expect(loaded.plugins.map((plugin) => plugin.name)).toEqual(['rig-plugin']);
  });

  it('rejects unresolvable rig refs', async () => {
    const { repo, admitted } = fixture();
    const resolver = new PluginResolver(admitted, testPath, testModuleLoader);
    await expect(resolver.resolveConfig('@missing/lint-config/configs/demo', repo)).rejects.toThrow(
      'Cannot resolve vibe-lint rig',
    );
  });

  it('awaits checks and returns rule-named exceptions as explicit failures', async () => {
    const checker = new PreflightChecker(testPath, new BoundaryResolver(testPath));
    const passed = config({
      name: 'test',
      rules: { test: { preflight: true, rule: 'test', rationale: '', check: async () => 'found' } },
    });
    expect(await checker.check('/repo/a.ts', passed)).toEqual([
      expect.objectContaining({ ruleId: 'test', message: 'found', durationMs: expect.any(Number) }),
    ]);
    passed.plugins[0]!.rules.test!.check = () => {
      throw new Error('broken');
    };
    expect(await checker.check('/repo/a.ts', passed)).toEqual([
      expect.objectContaining({
        ruleId: 'test',
        severity: 'error',
        failed: true,
        message: 'Rule "test" failed: broken',
      }),
    ]);
  });

  it('shares a concurrent core rules load only within the same resolver', async () => {
    const { admitted } = fixture();
    const resolver = new PluginResolver(admitted, testPath, testModuleLoader);
    const [[first], [second]] = await Promise.all([resolver.resolve(['core']), resolver.resolve(['core'])]);
    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect((await new PluginResolver(admitted, testPath, testModuleLoader).resolve(['core']))[0]).not.toBe(first);
  });
  it('checks static environment templates without evaluating workspace code', async () => {
    const { admitted, repo, write } = fixture();
    const [core] = await new PluginResolver(admitted, testPath, testModuleLoader).resolve(['core']);
    const check = async (source: string) => {
      write('repo/envSchema.ts', source);
      return core!.rules['env-schema-config-generatable']!.check!(path.join(repo, 'envSchema.ts'), repo);
    };
    expect(
      await check(
        "import { Schema } from 'effect'; throw new Error(); export const ConfigSchema=Schema.Struct({NAME:Schema.optional(Schema.String.check(Schema.isMinLength(32))).annotate({}),MODE:Schema.Literals(['on','off'])})",
      ),
    ).toBeNull();
    expect(await check('export const ConfigSchema=Schema.Struct({A:Schema.String,A:Schema.Number})')).toContain(
      'duplicate',
    );
    expect(await check('export const ConfigSchema=Schema.Struct({A:load()})')).toContain('scalar');
    expect(await check('const ConfigSchema=Schema.Struct({})')).toContain('Export');
    expect(await check('export const ConfigSchema=Schema.Struct({')).toContain('syntax');
    expect(await core!.rules['env-schema-config-generatable']!.check!('/repo/a.ts', '/repo')).toBeNull();
  });

  it(
    'applies the real core DI override and Pi telemetry ratchet under nested package configs',
    { timeout: 30_000 },
    async () => {
      const repo = path.resolve(import.meta.dirname, '../../../../..');
      const lint = createLintCore({
        path: testPath,
        moduleLoader: testModuleLoader,
        fs: createNodePlatform().env(repo),
        workspaceRoot: repo,
        homeDirectory: path.join(repo, '.tmp/vibe-lint-test-home'),
      });
      const sources = [
        'packages/core/po-core/src/server/pluginMount.ts',
        'packages/core/po-core/src/services/hostTelemetry/index.ts',
        'packages/core/po-agent/src/services/harness/index.ts',
        'packages/core/po-contract/src/services/context/index.ts',
      ];
      const files = [...sources, 'packages/core/po-agent/package.json', 'packages/core/po-contract/package.json'];
      const rules = (await lint.check(files, { mode: 'rules' })).appliedRules;
      for (const [ruleId, appliesTo] of [
        ['core-di-boundary', sources],
        ['no-pi-telemetry', files],
      ] as const) {
        expect(rules?.find((rule) => rule.ruleId === ruleId)).toMatchObject({
          severity: 'error',
          appliesTo: appliesTo.map((relative) => path.join(repo, relative)),
        });
      }
      const preflight = await lint.check(files, { mode: 'preflight' });
      expect(preflight.filesReviewed).toEqual(files.map((relative) => path.join(repo, relative)));
      expect(
        preflight.violations.filter(({ ruleId }) => ruleId === 'no-pi-telemetry' || ruleId === 'core-di-boundary'),
      ).toEqual([]);
    },
  );

  it('runs real repository presets in-process without rule exceptions', async () => {
    const repo = path.resolve(import.meta.dirname, '../../../../..');
    const admitted = createNodePlatform().env(repo);
    const loader = new ConfigLoader(
      admitted,
      new PluginResolver(admitted, testPath, testModuleLoader),
      new ConfigMerger(),
      {
        path: testPath,
        workspaceRoot: repo,
        homeDirectory: path.join(repo, '.tmp/vibe-lint-test-home'),
      },
    );
    const file = path.join(repo, 'layers/platform/po-model-guidance/src/services/modelGuidance/index.ts');
    const loaded = await loader.load(file);
    expect(loaded.plugins.map((plugin) => plugin.name)).toContain('po-extension');
    const diagnostics = await new PreflightChecker(testPath, new BoundaryResolver(testPath)).check(file, loaded);
    expect(diagnostics.filter((diagnostic) => diagnostic.failed)).toEqual([]);
  });
});
