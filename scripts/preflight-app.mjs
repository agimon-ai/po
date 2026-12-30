import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { format } from 'node:util';

import { listPublicPackages } from './list-packages.mjs';

function printStatus(...args) {
  process.stdout.write(format(...args) + '\n');
}
function printFailure(...args) {
  process.stderr.write(format(...args) + '\n');
}

const build = '.po/dev/build';
const out = '.nx-cache/preflight-app';
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
fs.mkdirSync(out, { recursive: true });

function check(name, command, args) {
  printStatus('\nChecking', name);
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    printFailure(name, 'failed:', result.signal ?? result.status);
    process.exitCode = 1;
  }
  return result.status;
}

const skipSync = process.argv.includes('--no-sync');
if (!skipSync) {
  const status = check('sync', process.execPath, [
    'packages/cli/po-cli/dist/bin/cli.mjs',
    'sync',
    '--environment',
    'dev',
  ]);
  if (status !== 0 && status !== 1) process.exit(status ?? 1);
  const current = read(build + '/current.json');
  if (status === 1) {
    const attempt = read(build + '/last-attempt.json');
    for (const root of attempt.roots)
      for (const failure of root.unsynced) printFailure(failure.selector, failure.reason, failure.stderr?.join('\n'));
    if (attempt.status !== 'partial' || attempt.generation !== current.generation) process.exit(1);
  }
}
const current = read(build + '/current.json');
const web = build + '/web/' + current.webKey;
const bundles = [
  web,
  build + '/native/' + current.nativeKey,
  ...current.mcpKeys.map((key) => build + '/mcp-app/' + key),
];
// Parse the actual emitted JS without applying source-style rules to minified code.
if (!skipSync) {
  fs.writeFileSync(out + '/syntax.json', '{}');
  check('bundle syntax', 'oxlint', ['-c', out + '/syntax.json', '--no-ignore', '-A', 'all', ...bundles]);
}

// Use the published composition, not every plugin installed in the checkout.
const roots = new Set(read(web + '/pluginRoots.json').map((dir) => path.relative(process.cwd(), dir)));
roots.add('packages/cli/po-cli');
roots.add('packages/clients/po-web');
const packages = listPublicPackages('.');
const byName = new Map(packages.map((p) => [p.manifest.name, p.directory]));
for (const dir of roots) {
  if (dir.startsWith('..') || !fs.existsSync(dir + '/package.json')) {
    roots.delete(dir);
    continue;
  }
  const manifest = read(dir + '/package.json');
  for (const dep of Object.keys({
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
    ...manifest.peerDependencies,
  })) {
    if (byName.has(dep)) roots.add(byName.get(dep));
  }
}
const paths = {};
const files = [];
const rootProfiles = new Map();
function readJsonc(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/\/\/.*|\/\*[\s\S]*?\*\//g, ''));
}
function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
for (const dir of [...roots].sort(comparePaths)) {
  const { name, exports } = read(dir + '/package.json');
  const runtimeEntriesPath = dir + '/runtimeEntries.json';
  const runtimeEntries = fs.existsSync(runtimeEntriesPath) ? read(runtimeEntriesPath) : null;
  for (const key of Object.keys(exports ?? {})) {
    const entry = key === '.' ? 'index' : key.slice(2);
    const candidates = [
      ...(typeof runtimeEntries?.[entry] === 'string' ? [runtimeEntries[entry]] : []),
      ...(entry.startsWith('extensions/')
        ? ['generated/' + entry.slice(11) + '.ts', 'generated/' + entry.slice(11) + '.tsx']
        : ['src/exports/' + entry + '.ts', 'src/exports/' + entry + '.tsx']),
    ];
    for (const candidate of candidates) {
      const file = dir + '/' + candidate;
      if (fs.existsSync(file)) {
        paths[name + key.slice(1)] = ['../../' + file];
        break;
      }
    }
  }
  const tsconfigPath = dir + '/tsconfig.json';
  const co = fs.existsSync(tsconfigPath) ? (readJsonc(tsconfigPath).compilerOptions ?? {}) : {};
  const lib = Array.isArray(co.lib) ? co.lib : [];
  const hasDom = lib.some((entry) => entry === 'DOM' || entry === 'DOM.Iterable');
  const isHono = co.jsxImportSource === 'hono/jsx';
  const types = Array.isArray(co.types) ? co.types.filter((t) => t !== 'vitest/globals') : ['node'];
  rootProfiles.set(dir, { hasDom, isHono, isNativeOnly: !hasDom && !isHono && !types.includes('node') });
  files.push(...fs.globSync(dir + '/{src,generated}/**/*.{ts,tsx,mts,cts}'));
}
files.sort(comparePaths);
// The strict preset omits some diagnostics. Include every rule shipped by the installed version.
const effect = 'node_modules/@effect/tsgo/';
const diagnostics = read(effect + 'schema.json').definitions.effectLanguageServicePluginDiagnosticSeverityDefinition
  .properties;
const lintRules = read(effect + 'oxlint-schema.json').definitions.DummyRuleMap.properties;
function asErrors(names) {
  if (!names.length) throw new Error('Missing Effect rule catalog');
  return Object.fromEntries(names.map((name) => [name, 'error']));
}
const diagnosticSeverity = asErrors(Object.keys(diagnostics));
const rules = asErrors(Object.keys(lintRules).filter((name) => name.startsWith('effecttsgo/')));
// TODO: Re-enable these rules as their migrations land. Keep correctness checks on.
for (const name of [
  'strictBooleanExpressions',
  'preferEffectArray',
  'asyncFunction',
  'preferEffectString',
  'missingPipeableSignature',
]) {
  const rule = 'effecttsgo/' + name.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase());
  if (!(name in diagnosticSeverity) || !(rule in rules)) throw new Error('Unknown Effect rule: ' + name);
  diagnosticSeverity[name] = 'off';
  rules[rule] = 'off';
}
const lintConfig = out + '/effect-oxlint.json';
fs.writeFileSync(lintConfig, JSON.stringify({ plugins: ['effecttsgo'], rules }, null, 2));
printStatus(
  'Effect rules at error severity:',
  Object.values(diagnosticSeverity).filter((severity) => severity === 'error').length,
  'TSRS,',
  Object.values(rules).filter((severity) => severity === 'error').length,
  'Oxlint',
);
const platforms = [
  {
    name: 'node',
    lib: ['ES2023', 'ES2024.Promise'],
    typeRoots: ['../../packages/clients/po-web/node_modules/@types'],
    types: ['node'],
  },
  {
    name: 'web',
    lib: ['ES2023', 'DOM', 'DOM.Iterable'],
    typeRoots: [
      '../../packages/clients/po-web/node_modules/@types',
      '../../packages/tooling/browse-tool/node_modules/@types',
    ],
    types: ['node', 'chrome'],
  },
  {
    name: 'hono',
    lib: ['ES2023'],
    jsxImportSource: 'hono/jsx',
    typeRoots: ['../../packages/clients/po-web/node_modules/@types'],
    types: ['node'],
  },
  {
    name: 'web-hono',
    lib: ['ES2024', 'DOM'],
    jsxImportSource: 'hono/jsx',
    typeRoots: [
      '../../packages/clients/po-web/node_modules/@types',
      '../../packages/tooling/browse-tool/node_modules/@types',
    ],
    types: ['node', 'chrome'],
  },
  {
    name: 'native',
    lib: ['ES2023'],
    types: [],
  },
];
const grouped = new Map(platforms.map((platform) => [platform.name, []]));
function classifyFile(file) {
  const match = file.match(/^(?:packages|layers)\/[^/]+\/[^/]+/);
  const profile = match ? rootProfiles.get(match[0]) : undefined;
  if (
    profile?.isNativeOnly ||
    /\.native\./.test(file) ||
    /\/generated\/native\./.test(file) ||
    /\/exports\/native\./.test(file) ||
    file.endsWith('/shims/react-native-reanimated.ts')
  )
    return 'native';
  if (profile?.isHono) return profile.hasDom ? 'web-hono' : 'hono';
  if (
    profile?.hasDom ||
    /\/\(frontend\)\//.test(file) ||
    /\/web\//.test(file) ||
    /\.web\./.test(file) ||
    /\.client\./.test(file)
  )
    return 'web';
  return 'node';
}
for (const file of files) grouped.get(classifyFile(file)).push(file);
const baseCompilerOptions = {
  plugins: [{ name: '@effect/language-service', diagnosticSeverity, ignoreEffectErrorsInTscExitCode: false }],
  target: 'ES2022',
  module: 'ESNext',
  moduleResolution: 'Bundler',
  jsx: 'react-jsx',
  strict: true,
  skipLibCheck: true,
  resolveJsonModule: true,
  allowImportingTsExtensions: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noImplicitReturns: true,
  noFallthroughCasesInSwitch: true,
  paths,
};
const sharedAmbientFiles = files.filter((file) => /(?:vite-env|viteAssets|styles|pdfjs-webpack)\.d\.ts$/.test(file));
const activeProjects = [];
for (const platform of platforms) {
  const platformFiles = grouped.get(platform.name);
  if (!platformFiles.length) continue;
  const projectFiles = [...new Set([...platformFiles, ...sharedAmbientFiles])];
  const projectPath = out + '/tsconfig.' + platform.name + '.json';
  const compilerOptions = {
    ...baseCompilerOptions,
    lib: platform.lib,
    ...(platform.jsxImportSource ? { jsxImportSource: platform.jsxImportSource } : {}),
    ...(platform.typeRoots ? { typeRoots: platform.typeRoots } : {}),
    types: platform.types,
  };
  fs.writeFileSync(
    projectPath,
    JSON.stringify(
      {
        extends: '../../tsconfig.effect.json',
        compilerOptions,
        files: projectFiles.map((f) => '../../' + f),
      },
      null,
      2,
    ),
  );
  activeProjects.push({ name: platform.name, path: projectPath, files: platformFiles });
}
// Expo and Electron have their own ambient types and module resolution. Keep them
// separate from the plugin profiles, but apply the same strict diagnostics.
for (const { name, dir, entries } of [
  { name: 'desktop', dir: 'internal/apps/desktop', entries: ['src/bin/main.ts', 'src/bin/preload.ts'] },
  { name: 'native-client', dir: 'packages/clients/po-native', entries: ['src/index.tsx'] },
  { name: 'expo', dir: 'internal/apps/native', entries: ['app.config.ts'] },
]) {
  if (!fs.existsSync(dir)) continue;
  const sources = [...new Set([...entries, ...fs.globSync('src/**/*.{ts,tsx}', { cwd: dir })])].sort(comparePaths);
  const projectPath = out + '/tsconfig.' + name + '.json';
  const projectFiles = sources.map((source) => dir + '/' + source);
  // The Expo entry imports the client TSX, not the Node-based app config.
  if (name === 'native-client' && fs.existsSync('internal/apps/native/index.js')) {
    projectFiles.push('internal/apps/native/index.js');
  }
  roots.add(dir);
  files.push(...projectFiles);
  fs.writeFileSync(
    projectPath,
    JSON.stringify(
      {
        extends: '../../' + dir + '/tsconfig.json',
        compilerOptions: {
          plugins: baseCompilerOptions.plugins,
          typeRoots: ['../../' + dir + '/node_modules/@types', '../../node_modules/@types'],
          ...(name === 'desktop' ? { types: ['node'] } : {}),
          // Include the JS entry without typechecking generated plugin bundles as JS source.
          ...(name === 'native-client' ? { allowJs: true } : {}),
        },
        include: [],
        files: projectFiles.map((file) => '../../' + file),
      },
      null,
      2,
    ),
  );
  activeProjects.push({ name, path: projectPath, files: projectFiles });
}
const project = out + '/tsconfig.json';
fs.writeFileSync(
  project,
  JSON.stringify(
    {
      files: [],
      references: activeProjects.map((entry) => ({ path: './tsconfig.' + entry.name + '.json' })),
    },
    null,
    2,
  ),
);
// Keep module scopes intact for both checkers. The flat view is for reading only.
const view = out + '/app.txt';
fs.writeFileSync(view, '');
for (const file of files) fs.appendFileSync(view, '// Source: ' + file + '\n' + fs.readFileSync(file, 'utf8') + '\n\n');
printStatus(
  view,
  roots.size,
  'packages,',
  files.length,
  'files,',
  Object.keys(paths).length,
  'source aliases,',
  activeProjects.map((entry) => entry.name + '=' + entry.files.length).join(' '),
);
for (const entry of activeProjects) {
  check('Effect TypeScript (' + entry.name + ')', 'effect-tsgo', ['tsrs', '--noEmit', '-p', entry.path]);
  const srcFiles = entry.files.filter((file) => !file.includes('/generated/'));
  if (!srcFiles.length) continue;
  const typedArgs = ['--type-aware', '--type-check', '--tsconfig', entry.path, ...srcFiles];
  // Electron's typeAware option is only valid in a root Oxlint config.
  const desktopOxlintConfig = 'internal/apps/desktop/.oxlintrc.json';
  const config =
    entry.name === 'desktop' && fs.existsSync(desktopOxlintConfig)
      ? ['-c', desktopOxlintConfig, '--disable-nested-config']
      : [];
  check('typed Oxlint (' + entry.name + ')', 'oxlint', [...config, ...typedArgs]);
  check('Effect Oxlint (' + entry.name + ')', 'effect-tsgo', [
    '--tsrs-lint',
    'oxlint',
    '-c',
    lintConfig,
    '--disable-nested-config',
    '-f',
    'unix',
    ...typedArgs,
  ]);
}
