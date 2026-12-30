// @ts-check
import fs from 'node:fs';
import path from 'node:path';

const pluginDir = 'packages/tooling/vibe-lint-plugin-po-';
export function pluginsBuilt() {
  return ['core', 'extension'].every((name) => fs.existsSync(pluginDir + name + '/dist/index.mjs'));
}

export function runtimeTargets() {
  return fs
    .globSync('{packages,layers}/*/*/{src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs},*.ts,*.tsx}', {
      exclude: [
        '**/node_modules/**',
        '**/dist/**',
        '**/testing/**',
        '**/tests/**',
        '**/__tests__/**',
        '**/*.{stories,test,spec,d}.*',
        '**/*.config.{ts,tsx}',
        '**/src/bin/**',
        '**/src/cli/**',
        '**/src/cli.ts',
      ],
    })
    .map((file) => file.replaceAll(path.sep, '/'))
    .filter((file) => fs.existsSync(file.split('/').slice(0, 3).join('/') + '/package.json'))
    .sort();
}

/**
 * @param {string} label
 * @param {string[]} entries
 * @param {ReadonlySet<string>} seen
 */
export function staleEntries(label, entries, seen) {
  return entries.filter((key) => !seen.has(key)).map((key) => label + ': stale entry ' + key);
}

/** @param {string[]} targets @param {Pick<Console, 'log'|'error'>} logger */
export async function checkNodeDi(targets = runtimeTargets(), logger = console) {
  if (!targets.length) throw new Error('No runtime targets found');
  const { default: extension } = await import('@agimon-ai/vibe-lint-plugin-po-extension');
  const { default: core } = await import('@agimon-ai/vibe-lint-plugin-po-core');
  const rules = [
    'no-direct-node-builtins',
    'no-raw-console',
    'no-empty-context-logging',
    'po-edge-portable',
    'core-di-boundary',
    'effect-plugin-boundary',
    'po-db-no-raw-sqlite',
    'po-db-no-raw-drizzle-drivers',
    'po-db-no-mutate-handle',
    'po-db-migrations-locked',
    'po-db-portable-query',
    'po-db-model-layout',
    'po-db-model-import-boundary',
    'po-db-dialect-runtime-boundary',
    'po-core-di-boundary',
  ].map((name) => {
    const rule = (name === 'po-core-di-boundary' ? core : extension).rules[name];
    if (!rule?.preflight || typeof rule.check !== 'function') throw new Error('Missing preflight: ' + name);
    return { name, check: rule.check.bind(rule) };
  });
  /** @param {string} name */
  const baseline = (name) =>
    JSON.parse(fs.readFileSync(pluginDir + 'extension/src/rules/' + name + 'Allowlist.json', 'utf8'));
  const seen = {
    files: new Set(),
  };
  const findings = [];
  // Only grandfather exact non-Node diagnostics. Changed and removed diagnostics fail closed.
  const legacy = new Map(
    Object.entries(
      JSON.parse(fs.readFileSync(new URL('./effect-plugin-boundary-baseline.json', import.meta.url), 'utf8')),
    ),
  );
  const packages = new Map();
  for (const file of targets) {
    const root = path.resolve(file.split('/').slice(0, 3).join('/'));
    if (!packages.has(root))
      packages.set(root, JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name);
    const absolute = path.resolve(file);
    seen.files.add(packages.get(root) + '/' + file.split('/').slice(3).join('/'));
    for (const { name, check } of rules) {
      const result = await check(absolute, root);
      const message = typeof result === 'string' || !result ? result : JSON.stringify(result);
      if (message && name === 'effect-plugin-boundary' && legacy.get(file) === message) legacy.delete(file);
      else if (message) findings.push(file + ' [' + name + '] ' + message);
    }
  }
  for (const file of legacy.keys()) findings.push('Stale Effect boundary diagnostic: ' + file);
  const sqlite = baseline('poDbRawSqlite');
  findings.push(
    ...staleEntries('sqlite', [...sqlite.shrinkOnly, ...Object.keys(sqlite.drivers ?? {})], seen.files),
    ...staleEntries('rawConsole', Object.keys(baseline('noRawConsole').shrinkOnly ?? {}), seen.files),
  );
  if (findings.length) {
    logger.error(findings.join('\n'));
    process.exitCode = 1;
  }
  logger.log(
    'Node DI: ' +
      targets.length +
      ' files, ' +
      packages.size +
      ' packages, ' +
      rules.length +
      ' rules, ' +
      findings.length +
      ' violations.',
  );
}

if (import.meta.main) await checkNodeDi();
