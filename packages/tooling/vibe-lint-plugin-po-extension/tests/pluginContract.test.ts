import poExtensionPlugin, { migration, poExtensionPlugin as namedPlugin, recommended, rules } from '../src/index.js';

const EXPECTED_RULE_IDS = [
  'clean-import-path',
  'codemode-namespace-access',
  'codemode-namespace-when',
  'composition-layout',
  'core-di-boundary',
  'data-type-placement',
  'dispose-external-subscriptions',
  'docs-grounded-claims',
  'docs-no-ai-slop',
  'docs-no-em-dash',
  'docs-no-opaque-internals',
  'docs-no-premature-feature-dumps',
  'docs-plain-language',
  'effect-error-class',
  'effect-plugin-boundary',
  'effect-root-contracts',
  'effect-runtime-only',
  'extension-side-boundary',
  'flat-service-layout',
  'follow-lifetime',
  'hook-metadata',
  'legacy-source-root',
  'native-plugin-tool-renderers',
  'neutral-extension-contracts',
  'no-ambient-host-access',
  'no-chord-import',
  'no-direct-node-builtins',
  'no-direct-tool-activation',
  'no-empty-context-logging',
  'no-forwarding-module',
  'no-internal-public-import',
  'no-live-global-registry',
  'no-manual-export-entries',
  'no-module-mutable-state',
  'no-protocol-channel-literals',
  'no-raw-console',
  'no-raw-pi-events',
  'no-same-runner-protocol',
  'no-sync-config-shims',
  'package-api-manifest',
  'package-layer-order',
  'pi-extension-default-factory',
  'pi-peer-version',
  'plugin-composition-wiring',
  'po-assistant-terminology',
  'po-clean-architecture-boundary',
  'po-constants',
  'po-curated-logo',
  'po-db-dialect-runtime-boundary',
  'po-db-migrations-locked',
  'po-db-model-import-boundary',
  'po-db-model-layout',
  'po-db-no-mutate-handle',
  'po-db-no-raw-drizzle-drivers',
  'po-db-no-raw-sqlite',
  'po-db-portable-query',
  'po-edge-portable',
  'po-folder-layout',
  'po-layer-boundary',
  'po-package-shape',
  'po-prompt-shape',
  'po-resource-kind',
  'po-server-plugin-shape',
  'ports-declared-in-types',
  'provider-owned-policy',
  'public-export-boundary',
  'routed-file-contract',
  'routed-file-position',
  'schema-placement',
  'service-boundary',
  'session-admission-boundary',
  'shared-session-services',
  'thin-pi-adapter',
  'tool-codemode-decoupled',
  'tool-output-owner',
  'web-plugin-entry',
  'web-plugin-generated-client-wiring',
  'web-plugin-import-allowlist',
  'web-plugin-manifest',
  'web-plugin-no-hand-built-api-url',
  'web-plugin-no-module-state',
  'web-plugin-protocol-layout',
  'web-plugin-tool-renderers',
  'web-plugin-typed-calls',
  'workspace-invocation',
  'workspace-invocation-review',
] as const;

/**
 * Rules a package enables by name rather than through a preset, because the
 * repository is still migrating to them and enables them at warn only where the
 * baseline is tracked.
 */
const EDITORIAL_DOCS_RULE_IDS: readonly string[] = [
  'docs-grounded-claims',
  'docs-no-ai-slop',
  'docs-no-opaque-internals',
  'docs-no-premature-feature-dumps',
  'docs-plain-language',
];
const OPT_IN_RULE_IDS: readonly string[] = [
  'core-di-boundary',
  'no-module-mutable-state',
  'docs-no-em-dash',
  ...EDITORIAL_DOCS_RULE_IDS,
];
const OFF_PRESET_RULE_IDS: readonly string[] = [];
const PRESET_RULE_IDS = EXPECTED_RULE_IDS.filter((ruleId) => !OPT_IN_RULE_IDS.includes(ruleId));

describe('Po extension plugin contract', () => {
  it('exposes the resolver default as the named plugin', () => {
    expect(poExtensionPlugin).toBe(namedPlugin);
    expect(poExtensionPlugin.name).toBe('po-extension');
    expect(poExtensionPlugin.rules).toBe(rules);
    expect(poExtensionPlugin.configs).toEqual({ migration, recommended });
  });

  it('publishes the complete rule set with valid contracts', () => {
    expect(Object.keys(rules).sort()).toEqual(EXPECTED_RULE_IDS);
    for (const [ruleId, def] of Object.entries(rules)) {
      expect(def.rationale.length).toBeGreaterThan(0);
      expect(def.rule.length).toBeGreaterThan(0);
      if (EDITORIAL_DOCS_RULE_IDS.includes(ruleId)) {
        expect(def.check).toBeUndefined();
        expect(def.passExamples?.length).toBeGreaterThan(0);
        expect(def.failExamples?.length).toBeGreaterThan(0);
      } else {
        expect(typeof def.check).toBe('function');
        expect(def.preflight).toBe(true);
      }
    }
  });

  it('enforces the declared layout rules', () => {
    for (const ruleId of [
      'public-export-boundary',
      'no-internal-public-import',
      'no-ambient-host-access',
      'no-forwarding-module',
      'ports-declared-in-types',
      'flat-service-layout',
      'no-ambient-host-access',
      'po-layer-boundary',
      'no-live-global-registry',
      'no-direct-tool-activation',
      'no-raw-pi-events',
      'no-same-runner-protocol',
      'effect-runtime-only',
      'effect-root-contracts',
      'po-clean-architecture-boundary',
      'po-constants',
      'routed-file-contract',
      'web-plugin-import-allowlist',
      'no-direct-node-builtins',
    ]) {
      expect(recommended.rules[ruleId], ruleId).toBe('error');
    }
    expect(recommended.rules['core-di-boundary']).toBeUndefined();
    expect(recommended.rules['po-edge-portable']).toBe('error');
    expect(Object.keys(recommended.rules).sort()).toEqual(PRESET_RULE_IDS);
    for (const ruleId of OPT_IN_RULE_IDS) expect(recommended.rules[ruleId], ruleId).toBeUndefined();
  });

  it('enforces clean import paths with every recommended rule', () => {
    expect(recommended.rules['clean-import-path']).toBe('error');
    for (const [ruleId, severity] of Object.entries(recommended.rules)) {
      const expected =
        ruleId === 'workspace-invocation-review' ? 'warn' : OFF_PRESET_RULE_IDS.includes(ruleId) ? 'off' : 'error';
      expect(severity, ruleId).toBe(expected);
    }
  });

  it('publishes only canonical architecture guidance and boundaries', () => {
    const patterns = poExtensionPlugin.patterns ?? {};
    for (const obsolete of ['adapters', 'commands', 'container', 'controllers', 'providers', 'tools']) {
      expect(patterns[`po-${obsolete}`]).toBeUndefined();
      expect(recommended.boundaries?.some((boundary) => boundary.name === obsolete)).toBe(false);
      for (const boundary of recommended.boundaries ?? []) {
        expect(boundary.allowedImports ?? []).not.toContain(`src/${obsolete}/**`);
      }
    }
    for (const root of ['extensions', 'services', 'models', 'constants', 'schemas', 'types']) {
      expect(patterns[`po-${root}`]?.includes).toContain(`src/${root}/**/*.ts`);
    }
    expect(patterns['po-exports']?.includes).toEqual(['src/exports/*.ts']);
    expect(patterns['po-services']?.description).toContain('src/services/{serviceName}/index.ts and type.ts');
  });

  it('limits migration artifacts to their intended consumers', () => {
    for (const { name, allowedImports = [] } of recommended.boundaries ?? []) {
      expect(allowedImports.includes('generated/migrations'), name).toBe(
        ['constants', 'exports', 'services'].includes(name),
      );
      for (const kind of ['migrations', 'models'])
        for (const dialect of ['sqlite', 'postgres'])
          for (const ext of ['', '.ts'])
            expect(allowedImports.includes('generated/' + kind + '.' + dialect + ext), name).toBe(
              ['exports', 'services'].includes(name),
            );
      expect(allowedImports.includes('generated/migrations.ts'), name).toBe(['exports', 'services'].includes(name));
      expect(allowedImports.includes('drizzle/migrations.lock.json'), name).toBe(name === 'tests');
      expect(allowedImports).not.toContain('drizzle/**');
      if (name !== 'tests') expect(allowedImports).not.toContain('generated/**');
    }
  });

  it('keeps host entries out of public forwarding and separate executable roots', () => {
    const boundaries = recommended.boundaries ?? [];
    const exported = boundaries.find((boundary) => boundary.name === 'exports')?.allowedImports ?? [];
    for (const root of ['extensions', 'bin', 'web', 'exports']) {
      expect(exported).not.toContain(`src/${root}/**`);
    }
    for (const root of ['constants', 'models', 'schemas', 'services', 'types']) {
      expect(exported).toContain(`src/${root}/**`);
    }
    const extensions = boundaries.find((boundary) => boundary.name === 'extensions')?.allowedImports ?? [];
    const bin = boundaries.find((boundary) => boundary.name === 'bin')?.allowedImports ?? [];
    expect(extensions).toContain('src/extensions/**');
    expect(extensions).not.toContain('src/bin/**');
    expect(bin).not.toContain('src/extensions/**');
    expect(bin).not.toContain('src/exports/**');
    const exceptions = recommended.overrides?.flatMap((override) => override.files) ?? [];
    expect(exceptions).toEqual(['src/extensions/**', 'tsdown.config.ts', 'vitest.config.ts']);
  });

  it('applies the browser boundary before the broader extension composition boundary', () => {
    const boundaries = recommended.boundaries ?? [];
    const browser = boundaries.findIndex((boundary) => boundary.name === 'web-plugin-routed');
    const extensions = boundaries.findIndex((boundary) => boundary.name === 'extensions');
    expect(browser).toBeGreaterThanOrEqual(0);
    expect(browser).toBeLessThan(extensions);
    expect(boundaries[browser]?.pattern).toBe('src/extensions/**/(frontend)/**');
    // The hand-written src/extensions/web.ts entry is retired: a routed package
    // builds generated/web.ts instead, so nothing targets that literal path.
    expect(boundaries.some((boundary) => boundary.pattern === 'src/extensions/web.ts')).toBe(false);
    expect(poExtensionPlugin.patterns?.['po-web-plugin-entry']).toBeUndefined();
    expect(poExtensionPlugin.patterns?.['po-web-plugin-store']?.includes).toEqual([
      'src/extensions/**/_lib/**/*Store.ts',
    ]);
  });

  it('has no terminal presentation boundary or public TUI allowance', () => {
    const boundaries = recommended.boundaries ?? [];
    expect(boundaries.some((boundary) => boundary.name === 'cli-routed-presentation' || boundary.name === 'tui')).toBe(
      false,
    );
    expect(poExtensionPlugin.patterns?.['po-tui']).toBeUndefined();
    for (const boundary of boundaries) expect(boundary.allowedImports ?? []).not.toContain('src/tui/**');
    const browser = boundaries.find((boundary) => boundary.name === 'web-plugin-routed');
    expect(browser?.allowedImports).not.toContain('src/services/**');
  });

  it('provides a warning-only migration preset', () => {
    expect(migration.rules).toEqual(
      Object.fromEntries(
        PRESET_RULE_IDS.map((ruleId) => [ruleId, OFF_PRESET_RULE_IDS.includes(ruleId) ? 'off' : 'warn']),
      ),
    );
  });

  it('retires the src/web boundary and keeps the browser patterns on colocated folders', () => {
    expect(recommended.boundaries?.some((boundary) => boundary.name === 'web-plugin')).toBe(false);
    expect(recommended.boundaries?.some((boundary) => boundary.pattern === 'src/web/**')).toBe(false);
    // tests reach the browser half through the src/** entry, so no separate
    // web entry is needed here any more.
    expect(recommended.boundaries).toContainEqual({
      name: 'tests',
      pattern: 'tests/**',
      allowedImports: ['src/**', 'tests/**', 'generated/**', 'drizzle/migrations.lock.json'],
    });
    for (const id of ['po-web-plugin-store', 'po-web-plugin-components', 'po-web-plugin-lib']) {
      const includes = poExtensionPlugin.patterns?.[id]?.includes ?? [];
      expect(includes.length, id).toBeGreaterThan(0);
      expect(
        includes.every((include) => include.startsWith('src/extensions/')),
        id,
      ).toBe(true);
    }
  });

  it('publishes contribution guidance for scaffold manifests and Liquid templates', () => {
    const pattern = poExtensionPlugin.patterns?.['po-scaffold-templates'];
    expect(pattern?.includes).toEqual(['**/templates/*/scaffold.yaml', '**/templates/**/*.liquid']);
    for (const guidance of [
      'extends are add-only',
      'host scope and dispose',
      'package.json "files" allowlist',
      'workspace-relative boilerplate patterns',
      'no include, render, or layout tags',
      'openTemplate to read only from the selected template',
    ]) {
      expect(pattern?.description).toContain(guidance);
    }
  });

  it('publishes prompts as a resource pattern and isolated boundary', () => {
    expect(poExtensionPlugin.patterns?.['po-prompts']?.includes).toEqual(['src/prompts/**']);
    expect(recommended.boundaries).toContainEqual({
      name: 'prompts',
      pattern: 'src/prompts/**',
      allowedImports: ['src/prompts/**'],
    });
  });
});
