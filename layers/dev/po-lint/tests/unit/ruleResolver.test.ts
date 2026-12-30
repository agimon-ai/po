import { RuleResolver } from '../../src/services/ruleResolver';
import type { ResolvedConfig, RuleDefinition, Severity, VibeLintPlugin } from '../../src/types/vibeLint';
import { testPath } from '../testPath';

function makeRule(id: string): RuleDefinition {
  return { rule: id, rationale: `rationale for ${id}` };
}

function makePlugin(name: string, ruleIds: string[]): VibeLintPlugin {
  const rules: Record<string, RuleDefinition> = {};
  for (const id of ruleIds) {
    rules[id] = makeRule(id);
  }
  return { name, rules };
}

function makeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    configRoot: overrides.configRoot ?? '/project',
    rules: overrides.rules ?? new Map<string, Severity>(),
    ruleOptions: overrides.ruleOptions,
    overrides: overrides.overrides ?? [],
    boundaries: overrides.boundaries ?? [],
    ignore: overrides.ignore ?? [],
    plugins: overrides.plugins ?? [],
  };
}

describe('RuleResolver', () => {
  const resolver = new RuleResolver(testPath);

  it('returns base rules from config with definitions', () => {
    const plugin = makePlugin('core', ['no-any', 'no-console']);
    const config = makeConfig({
      rules: new Map<string, Severity>([
        ['no-any', 'error'],
        ['no-console', 'warn'],
      ]),
      plugins: [plugin],
    });

    const result = resolver.resolve('src/index.ts', config);

    expect(result.size).toBe(2);
    expect(result.get('no-any')).toEqual({
      severity: 'error',
      definition: makeRule('no-any'),
      pluginName: 'core',
    });
    expect(result.get('no-console')).toEqual({
      severity: 'warn',
      definition: makeRule('no-console'),
      pluginName: 'core',
    });
  });

  it('skips rules not found in any plugin', () => {
    const plugin = makePlugin('core', ['no-any']);
    const config = makeConfig({
      rules: new Map<string, Severity>([
        ['no-any', 'error'],
        ['unknown-rule', 'warn'],
      ]),
      plugins: [plugin],
    });

    const result = resolver.resolve('src/index.ts', config);

    expect(result.size).toBe(1);
    expect(result.has('unknown-rule')).toBe(false);
  });

  it('applies overrides when file matches glob', () => {
    const plugin = makePlugin('core', ['no-any', 'no-console']);
    const config = makeConfig({
      rules: new Map<string, Severity>([['no-any', 'warn']]),
      overrides: [
        {
          files: ['src/tests/**'],
          rules: { 'no-console': 'error' },
        },
      ],
      plugins: [plugin],
    });

    const result = resolver.resolve('src/tests/foo.test.ts', config);

    expect(result.size).toBe(2);
    expect(result.get('no-console')?.severity).toBe('error');
  });

  it('applies overrides when the file path is absolute under configRoot', () => {
    const plugin = makePlugin('core', ['no-any', 'no-console']);
    const config = makeConfig({
      configRoot: '/project',
      rules: new Map<string, Severity>([['no-any', 'warn']]),
      overrides: [
        {
          files: ['src/tests/**'],
          rules: { 'no-console': 'error' },
        },
      ],
      plugins: [plugin],
    });

    const result = resolver.resolve('/project/src/tests/foo.test.ts', config);

    expect(result.size).toBe(2);
    expect(result.get('no-console')?.severity).toBe('error');
  });

  it('does not apply overrides when file does not match', () => {
    const plugin = makePlugin('core', ['no-any', 'no-console']);
    const config = makeConfig({
      rules: new Map<string, Severity>([['no-any', 'error']]),
      overrides: [
        {
          files: ['src/tests/**'],
          rules: { 'no-console': 'warn' },
        },
      ],
      plugins: [plugin],
    });

    const result = resolver.resolve('src/lib/utils.ts', config);

    expect(result.size).toBe(1);
    expect(result.has('no-console')).toBe(false);
  });

  it('later overrides win over earlier ones', () => {
    const plugin = makePlugin('core', ['no-any']);
    const config = makeConfig({
      rules: new Map<string, Severity>([['no-any', 'warn']]),
      overrides: [
        {
          files: ['src/**'],
          rules: { 'no-any': 'error' },
        },
        {
          files: ['src/**'],
          rules: { 'no-any': 'warn' },
        },
      ],
      plugins: [plugin],
    });

    const result = resolver.resolve('src/index.ts', config);

    expect(result.get('no-any')?.severity).toBe('warn');
  });

  it('passes normalized base options through resolved rules', () => {
    const plugin = makePlugin('core', ['no-any']);
    const config = makeConfig({
      rules: new Map<string, Severity>([['no-any', 'error']]),
      ruleOptions: new Map([['no-any', { zeta: true, alpha: ['src/**'] }]]),
      plugins: [plugin],
    });

    const result = resolver.resolve('src/index.ts', config);

    expect(result.get('no-any')?.options).toEqual({ alpha: ['src/**'], zeta: true });
  });

  it('preserves options for scalar overrides and replaces them for tuple overrides', () => {
    const plugin = makePlugin('core', ['no-any']);
    const config = makeConfig({
      rules: new Map<string, Severity>([['no-any', 'error']]),
      ruleOptions: new Map([['no-any', { inherited: true, removed: true }]]),
      overrides: [
        { files: ['src/**'], rules: { 'no-any': 'warn' } },
        { files: ['src/replaced/**'], rules: { 'no-any': ['error', { inherited: false }] } },
      ],
      plugins: [plugin],
    });

    expect(resolver.resolve('src/kept.ts', config).get('no-any')).toMatchObject({
      severity: 'warn',
      options: { inherited: true, removed: true },
    });
    expect(resolver.resolve('src/replaced/index.ts', config).get('no-any')).toMatchObject({
      severity: 'error',
      options: { inherited: false },
    });
  });

  it('filters out rules with severity off', () => {
    const plugin = makePlugin('core', ['no-any', 'no-console']);
    const config = makeConfig({
      rules: new Map<string, Severity>([
        ['no-any', 'error'],
        ['no-console', 'off'],
      ]),
      plugins: [plugin],
    });

    const result = resolver.resolve('src/index.ts', config);

    expect(result.size).toBe(1);
    expect(result.has('no-console')).toBe(false);
  });

  it('override can turn off a base rule', () => {
    const plugin = makePlugin('core', ['no-any']);
    const config = makeConfig({
      rules: new Map<string, Severity>([['no-any', 'error']]),
      overrides: [
        {
          files: ['src/tests/**'],
          rules: { 'no-any': 'off' },
        },
      ],
      plugins: [plugin],
    });

    const result = resolver.resolve('src/tests/foo.test.ts', config);

    expect(result.size).toBe(0);
    expect(result.has('no-any')).toBe(false);
  });

  it('handles empty overrides', () => {
    const plugin = makePlugin('core', ['no-any']);
    const config = makeConfig({
      rules: new Map<string, Severity>([['no-any', 'error']]),
      overrides: [],
      plugins: [plugin],
    });

    const result = resolver.resolve('src/index.ts', config);

    expect(result.size).toBe(1);
    expect(result.get('no-any')?.severity).toBe('error');
  });

  it('does not resolve a path-scoped rule when the base preset leaves it off', () => {
    const plugin = makePlugin('core', ['barrel-pure-reexport']);
    const config = makeConfig({
      rules: new Map<string, Severity>([['barrel-pure-reexport', 'off']]),
      overrides: [
        {
          files: ['src/index.ts'],
          rules: { 'barrel-pure-reexport': 'error' },
        },
      ],
      plugins: [plugin],
    });

    const result = resolver.resolve('src/services/payment.ts', config);

    expect(result.has('barrel-pure-reexport')).toBe(false);
  });

  it('re-enables a path-scoped rule through overrides for matching barrel files', () => {
    const plugin = makePlugin('core', ['barrel-pure-reexport']);
    const config = makeConfig({
      rules: new Map<string, Severity>([['barrel-pure-reexport', 'off']]),
      overrides: [
        {
          files: ['src/index.ts'],
          rules: { 'barrel-pure-reexport': 'error' },
        },
      ],
      plugins: [plugin],
    });

    const result = resolver.resolve('src/index.ts', config);

    expect(result.get('barrel-pure-reexport')).toEqual({
      severity: 'error',
      definition: makeRule('barrel-pure-reexport'),
      pluginName: 'core',
    });
  });

  describe('config root scoping', () => {
    const plugin = makePlugin('core', ['no-default-export']);
    const configWithOverride = () =>
      makeConfig({
        configRoot: '/repo/backend/apis/example-api',
        rules: new Map<string, Severity>([['no-default-export', 'error']]),
        overrides: [{ files: ['src/entry/cloudflare/api.ts'], rules: { 'no-default-export': 'off' } }],
        plugins: [plugin],
      });

    it('applies a project-relative override to an absolute path inside the config root', () => {
      const result = resolver.resolve(
        '/repo/backend/apis/example-api/src/entry/cloudflare/api.ts',
        configWithOverride(),
      );

      expect(result.has('no-default-export')).toBe(false);
    });

    it('still applies base rules to other files under the same root', () => {
      const result = resolver.resolve('/repo/backend/apis/example-api/src/services/Thing.ts', configWithOverride());

      expect(result.has('no-default-export')).toBe(true);
    });

    // Regression: pairing a file with another project's config left it normalised to an absolute
    // path, so every override missed and rules the owning project disabled were reported anyway.
    it('resolves no rules for a file outside the config root rather than ignoring its overrides', () => {
      const result = resolver.resolve('/repo/apps/example-app/src/main.tsx', configWithOverride());

      expect(result.size).toBe(0);
    });
  });
});
