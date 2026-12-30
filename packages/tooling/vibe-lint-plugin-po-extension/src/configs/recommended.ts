import type { BoundaryConfig, OverrideConfig, PluginConfigPreset, Severity } from '@agimon-ai/po-lint';

const rules: Record<string, Severity> = {
  'composition-layout': 'error',
  'routed-file-position': 'error',
  'routed-file-contract': 'error',
  'extension-side-boundary': 'error',
  'legacy-source-root': 'error',
  'plugin-composition-wiring': 'error',
  'hook-metadata': 'error',
  'po-constants': 'error',
  'neutral-extension-contracts': 'error',
  'po-edge-portable': 'error',
  'no-direct-node-builtins': 'error',
  'no-empty-context-logging': 'error',
  'no-raw-console': 'error',
  'no-chord-import': 'error',
  'codemode-namespace-when': 'error',
  'codemode-namespace-access': 'error',
  'tool-codemode-decoupled': 'error',
  'tool-output-owner': 'error',
  'follow-lifetime': 'error',
  'po-db-no-raw-sqlite': 'error',
  'po-db-no-raw-drizzle-drivers': 'error',
  'po-db-no-mutate-handle': 'error',
  'po-db-migrations-locked': 'error',
  'po-db-portable-query': 'error',
  'po-db-model-layout': 'error',
  'po-db-model-import-boundary': 'error',
  'po-db-dialect-runtime-boundary': 'error',
  'po-folder-layout': 'error',
  'po-clean-architecture-boundary': 'error',
  'public-export-boundary': 'error',
  'no-internal-public-import': 'error',
  'no-forwarding-module': 'error',
  'ports-declared-in-types': 'error',
  'flat-service-layout': 'error',
  'no-ambient-host-access': 'error',
  'no-sync-config-shims': 'error',
  'effect-plugin-boundary': 'error',
  'package-layer-order': 'error',
  'po-layer-boundary': 'error',
  'clean-import-path': 'error',
  'service-boundary': 'error',
  'session-admission-boundary': 'error',
  'workspace-invocation': 'error',
  'workspace-invocation-review': 'warn',
  'shared-session-services': 'error',
  'schema-placement': 'error',
  'data-type-placement': 'error',
  'effect-error-class': 'error',
  'po-curated-logo': 'error',
  'po-package-shape': 'error',
  'po-prompt-shape': 'error',
  'po-resource-kind': 'error',
  'po-server-plugin-shape': 'error',
  'pi-peer-version': 'error',
  'effect-runtime-only': 'error',
  'effect-root-contracts': 'error',
  'no-live-global-registry': 'error',
  'no-manual-export-entries': 'error',
  'pi-extension-default-factory': 'error',
  'thin-pi-adapter': 'error',
  'no-raw-pi-events': 'error',
  'no-same-runner-protocol': 'error',
  'no-protocol-channel-literals': 'error',
  'dispose-external-subscriptions': 'error',
  'provider-owned-policy': 'error',
  'no-direct-tool-activation': 'error',
  'web-plugin-entry': 'error',
  'web-plugin-generated-client-wiring': 'error',
  'web-plugin-import-allowlist': 'error',
  'package-api-manifest': 'error',
  'web-plugin-manifest': 'error',
  'web-plugin-no-hand-built-api-url': 'error',
  'web-plugin-no-module-state': 'error',
  'web-plugin-protocol-layout': 'error',
  'web-plugin-typed-calls': 'error',
  'web-plugin-tool-renderers': 'error',
  'native-plugin-tool-renderers': 'error',
  // Rejects 'bot' wording for Po sessions; legacy wire keys are fenced inline or in the shrink-only allowlist.
  'po-assistant-terminology': 'error',
};

/**
 * A layer is reachable both as a directory and as files within it. Barrel
 * imports are written without the /index suffix, so `../types` resolves to the
 * directory itself and a `src/types/**` glob alone would not match it.
 */
function layer(...roots: string[]): string[] {
  return roots.flatMap((root) => [`src/${root}`, `src/${root}/**`]);
}

/**
 * The canonical layer graph, kept in step with ALLOWED_ROOT_DEPENDENCIES in
 * ../rules/architecture.ts. po-layer-boundary enforces this direction from
 * TypeScript and boundary-import-allowlist enforces it from these globs, so the
 * two have to agree.
 *
 * Boundaries match first-wins and a preset's are ranked below any a package
 * declares, so a package can still replace one of these outright.
 */
const boundaries: BoundaryConfig[] = [
  {
    name: 'browser-export',
    pattern: 'src/exports/webClient.ts',
    allowedImports: ['generated/web', 'generated/web.ts'],
  },
  { name: 'constants', pattern: 'src/constants/**', allowedImports: [...layer('constants'), 'generated/migrations'] },
  {
    name: 'exports',
    pattern: 'src/exports/**',
    allowedImports: [
      ...layer('constants', 'dataTypes', 'models', 'schemas', 'services', 'types'),
      'generated/migrations',
      'generated/migrations.ts',
      'generated/migrations.sqlite',
      'generated/migrations.sqlite.ts',
      'generated/migrations.postgres',
      'generated/migrations.postgres.ts',
      'generated/models.sqlite',
      'generated/models.sqlite.ts',
      'generated/models.postgres',
      'generated/models.postgres.ts',
    ],
  },
  { name: 'types', pattern: 'src/types/**', allowedImports: layer('constants', 'types') },
  { name: 'dataTypes', pattern: 'src/dataTypes/**', allowedImports: layer('constants', 'dataTypes', 'types') },
  {
    name: 'schemas',
    pattern: 'src/schemas/**',
    allowedImports: layer('constants', 'dataTypes', 'schemas', 'types'),
  },
  {
    name: 'models',
    pattern: 'src/models/**',
    allowedImports: layer('constants', 'dataTypes', 'models', 'schemas', 'types'),
  },
  {
    name: 'services',
    pattern: 'src/services/**',
    allowedImports: [
      ...layer('constants', 'dataTypes', 'models', 'schemas', 'services', 'types'),
      'generated/migrations',
      'generated/migrations.ts',
      'generated/migrations.sqlite',
      'generated/migrations.sqlite.ts',
      'generated/migrations.postgres',
      'generated/migrations.postgres.ts',
      'generated/models.sqlite',
      'generated/models.sqlite.ts',
      'generated/models.postgres',
      'generated/models.postgres.ts',
    ],
  },
  {
    // The browser half of a folder-routed package, kept to the browser-only
    // policy before general composition. Matched by position rather than by a
    // literal path, so a (frontend) group anywhere in the tree is held to it.
    name: 'web-plugin-routed',
    pattern: 'src/extensions/**/(frontend)/**',
    allowedImports: [
      'src/types',
      'src/types/**',
      'src/constants',
      'src/constants/**',
      'src/dataTypes',
      'src/dataTypes/**',
      'src/schemas',
      'src/schemas/**',
      'src/extensions/**/(frontend)/**',
      // The build's typed API client. Kept in step with the bare-specifier
      // list in web-plugin-import-allowlist: one rule reads the AST and this
      // one reads globs, and a browser file has to satisfy both, so a target
      // added to one and not the other is allowed and rejected at once.
      'generated/client',
      'generated/client.ts',
      'generated/client.native',
      'generated/client.native.ts',
    ],
  },
  {
    name: 'extensions',
    pattern: 'src/extensions/**',
    allowedImports: [
      ...layer('constants', 'dataTypes', 'extensions', 'models', 'schemas', 'services', 'types'),
      // Self-contained MCP App assets are build output, not generated host entrypoints.
      'generated/mcp-apps/**',
    ],
  },
  {
    name: 'prompts',
    pattern: 'src/prompts/**',
    allowedImports: ['src/prompts/**'],
  },
  {
    name: 'bin',
    pattern: 'src/bin/**',
    allowedImports: layer('bin', 'constants', 'dataTypes', 'models', 'schemas', 'services', 'types'),
  },
  // generated/** is the routed package's host entries, which its contract and
  // lifecycle tests import to validate the native host contracts.
  {
    name: 'tests',
    pattern: 'tests/**',
    allowedImports: ['src/**', 'tests/**', 'generated/**', 'drizzle/migrations.lock.json'],
  },
  {
    name: 'metadata',
    pattern:
      '{.oxlintrc.json,CHANGELOG.md,LICENSE,README.md,llms.txt,package.json,project.json,tsconfig.json,tsdown.config.ts,vitest.config.ts,po-lint.config.yaml}',
  },
];

/**
 * Host loaders and build tools require default exports at their entries, and
 * so does the folder convention: a routed file under src/extensions declares
 * one contribution through its default export, the way a Next.js route does.
 */
const overrides: OverrideConfig[] = [
  {
    files: ['src/extensions/**', 'tsdown.config.ts', 'vitest.config.ts'],
    rules: { 'no-default-export': 'off', 'direct-export-only': 'off' },
  },
];

export const recommended: PluginConfigPreset = { rules, boundaries, overrides };

export const migration: PluginConfigPreset = {
  rules: Object.fromEntries(
    Object.entries(rules).map(([ruleId, severity]) => [ruleId, severity === 'off' ? 'off' : ('warn' as const)]),
  ),
  boundaries,
  overrides,
};
