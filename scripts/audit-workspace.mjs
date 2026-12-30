import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { assertDispensableEdge, declaresOptional } from './audit-workspace-boundary.mjs';
import { TARGETS } from './fetch-runner-binaries.mjs';

const root = process.cwd();
/** Published packages leave out code source maps; other `.map` files are runtime data and still ship. */
const sourceMapExclusion = '!dist/**/*.{js,mjs,cjs,ts,mts,cts,css}.map';
// Historical literals are allowed in tests that prove they are ignored, and where old commits are named.
const legacyBrand = ['do', 'om'].join('');
const legacyNames = new RegExp(`${legacyBrand}|\\bd${'pi'}\\b`, 'i');
const historicalLiterals = new Map([
  // A secret-scan exception names a test file as it was called in an old commit.
  ['.github/gitleaks.toml', [`${legacyBrand}LogExtension`]],
  ['packages/cli/po-cli/tests/utils/utils.test.ts', [`'.${legacyBrand}'`]],
  ['packages/core/po-core/tests/runtime/services/piSettings.test.ts', [`'@agimon-ai/${legacyBrand}pi'`]],
  ['packages/core/po-core/tests/runtime/unit/adapters/server/sessionFilesApi.test.ts', [`'.${legacyBrand}ignore'`]],
  ['packages/default/po-file-edit/tests/unit/adapters/webFilesChannel.test.ts', [`'.${legacyBrand}ignore'`]],
  ['packages/default/po-file-edit/tests/unit/adapters/fileEditPaths.test.ts', [`'${legacyBrand}-file-edit'`]],
  ['packages/default/po-runner/tests/services/RunnerPathsScope.test.ts', [`'${legacyBrand}-runner'`]],
  ['packages/default/po-runner/tests/services/RunnerSessionIdentity.test.ts', [`'${legacyBrand}-runner'`]],
  ['packages/modes/po-plan/tests/unit/adapters/planPointer.test.ts', [`'${legacyBrand}-plan'`]],
  ['packages/modes/po-voice/tests/extensionBoundary.test.ts', [`'${legacyBrand}-voice'`]],
  ['packages/foundations/po-config/tests/init.test.ts', [`'.${legacyBrand}'`]],
  ['packages/foundations/po-config/tests/presets.test.ts', [`'.${legacyBrand}'`]],
  ['packages/foundations/po-config/tests/setup.ts', [`'.${legacyBrand}'`]],
  [
    'packages/foundations/po-config/tests/hostEntries.test.ts',
    [`/\\.${legacyBrand}|load${'D' + legacyBrand.slice(1)}Config/u`],
  ],
]);
const sourceFiles = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 10 * 1024 * 1024,
})
  .split('\0')
  .filter(Boolean);
auditLicenses(sourceFiles);

// License policy. The AGPL proxy port keeps its license, core and po-logsink
// and its registry client are MIT, Po Cloud is proprietary, and everything else is FSL-1.1-MIT.
// Packed installs prove the files ship; this proves they agree.
function auditLicenses(files) {
  const upstream = new Map([['packages/utils/po-mcp-proxy', 'AGPL-3.0']]);
  const firstLines = {
    MIT: 'MIT License',
    'FSL-1.1-MIT': '# Functional Source License, Version 1.1, MIT Future License',
    UNLICENSED: 'Copyright (c) 2026 Agimon Pty Ltd. All rights reserved.',
  };
  const permissive = new Set(['MIT', 'Apache-2.0', 'MIT OR Apache-2.0']);
  const hasInternalDir = fs.existsSync(path.join(root, 'internal'));
  const expectedLicense = (directory) => {
    if (upstream.has(directory)) return upstream.get(directory);
    if (directory.startsWith('packages/utils/po-runner-rmux-')) return 'MIT OR Apache-2.0';
    if (directory.startsWith('packages/utils/po-runner-rtk-')) return 'Apache-2.0';
    // Core depends on LogSink and its portable registry client. Keep this whole chain MIT.
    if (
      directory.startsWith('packages/core/') ||
      directory === 'packages/tooling/po-logsink' ||
      directory === 'packages/utils/po-registry-client'
    )
      return 'MIT';
    if (
      hasInternalDir &&
      (directory === 'internal/apps/cloud' ||
        directory.startsWith('internal/apps/cloud/') ||
        directory === 'internal/tests/profile-composition' ||
        directory === 'internal/tests/will-unsendbox')
    ) {
      return 'UNLICENSED';
    }
    return 'FSL-1.1-MIT';
  };
  // Built from parts so this file does not trip its own check.
  const retired = new RegExp([['BU', 'SL'].join(''), ['Business Source', 'License'].join(' ')].join('|'), 'u');
  const retiredAllowed = new Map([
    [
      'README.md',
      `Versions released prior to this migration remain under the ${['Business Source', 'License'].join(' ')} 1.1.`,
    ],
    [
      'README.vi.md',
      `Các phiên bản phát hành trước đợt chuyển đổi này vẫn áp dụng ${['Business Source', 'License'].join(' ')} 1.1.`,
    ],
    ['README.zh-CN.md', `在此迁移之前发布的版本仍适用 ${['Business Source', 'License'].join(' ')} 1.1。`],
    // Lockfile metadata of an already-published @agimon-ai/po-cloudflare version.
    ['templates/po-selfhost-cloudflare/package-lock.json', `"license": "${['BU', 'SL'].join('')}-1.1"`],
  ]);
  const licenseByName = new Map();
  const manifestsByDirectory = [];
  for (const file of new Set(files)) {
    const fullPath = path.join(root, file);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
    const bytes = fs.readFileSync(fullPath);
    if (!bytes.includes(0)) {
      const allowed = retiredAllowed.get(file);
      const text = allowed ? bytes.toString('utf8').replaceAll(allowed, '') : bytes.toString('utf8');
      if (retired.test(text)) fail(`Retired license reference in ${file}`);
    }
    if (file.includes('/tests/fixtures/')) continue;
    const base = path.basename(file);
    if (file.startsWith('templates/') || file.includes('/templates/')) {
      if (base === 'LICENSE.liquid' && bytes.toString('utf8').split('\n')[0] !== firstLines['FSL-1.1-MIT']) {
        fail(`${file} must render the FSL-1.1-MIT license`);
      }
      if (
        base === 'package.json.liquid' &&
        !bytes.includes('"private": true') &&
        !bytes.includes('"license": "FSL-1.1-MIT"')
      ) {
        fail(`${file} must declare "license": "FSL-1.1-MIT"`);
      }
      continue;
    }
    if (base !== 'package.json' && base !== 'plugin.json') continue;
    const manifest = JSON.parse(bytes.toString('utf8'));
    const directory = path.dirname(base === 'plugin.json' ? path.dirname(file) : file);
    const expected = expectedLicense(directory === '.' ? '' : directory);
    if (manifest.license !== expected) fail(`${file} must declare license ${expected}, found ${manifest.license}`);
    if (base === 'plugin.json') continue;
    if (manifest.name) licenseByName.set(manifest.name, manifest.license);
    manifestsByDirectory.push({ file, directory, manifest });
  }
  for (const { file, directory, manifest } of manifestsByDirectory) {
    const licenseFile = path.join(root, directory, 'LICENSE');
    const firstLine = firstLines[manifest.license];
    if (firstLine && !upstream.has(directory)) {
      if (fs.existsSync(licenseFile)) {
        if (fs.readFileSync(licenseFile, 'utf8').split('\n')[0] !== firstLine) {
          fail(`${path.join(directory, 'LICENSE')} does not match ${manifest.license}`);
        }
      } else if (manifest.private !== true) {
        fail(`${file} is publishable but has no LICENSE`);
      }
    }
    if (fs.existsSync(path.join(root, directory, 'NOTICE')) && manifest.files && !manifest.files.includes('NOTICE')) {
      fail(`${file} must list NOTICE in files`);
    }
    if (manifest.private !== true && manifest.files?.includes('dist') && !manifest.files.includes(sourceMapExclusion)) {
      fail(`${file} must list ${JSON.stringify(sourceMapExclusion)} in files so source maps are not published`);
    }
    if (manifest.license !== 'MIT') continue;
    // A permissive package must not pull a restrictive one in at runtime.
    for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const name of Object.keys(manifest[section] ?? {})) {
        const target = licenseByName.get(name);
        if (target !== undefined && !permissive.has(target)) {
          fail(`MIT package ${manifest.name} depends on ${name} (${target}) through ${section}`);
        }
      }
    }
  }
}
for (const file of new Set(sourceFiles)) {
  const fullPath = path.join(root, file);
  if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
  if (legacyNames.test(file)) fail(`Legacy product name in source path: ${file}`);
  const bytes = fs.readFileSync(fullPath);
  if (bytes.includes(0)) continue;
  let text = bytes.toString('utf8');
  if (file === 'README.md') {
    const upstream = legacyBrand[0].toUpperCase() + legacyBrand.slice(1);
    text = text.replace(
      `[${upstream} Emacs Core](https://github.com/${legacyBrand}emacs/core)`,
      'upstream attribution',
    );
  }
  if (file === 'pnpm-lock.yaml') text = text.replace(/integrity: [^}\n]+/g, 'integrity: verified separately');
  for (const literal of historicalLiterals.get(file) ?? []) text = text.replaceAll(literal, 'historical test input');
  for (const [index, line] of text.split('\n').entries()) {
    if (legacyNames.test(line)) fail(`Legacy product name in ${file}:${index + 1}`);
  }
}

const packageGroups = [
  path.join(root, 'packages', 'cli'),
  path.join(root, 'packages', 'core'),
  path.join(root, 'packages', 'hosts'),
  path.join(root, 'packages', 'foundations'),
  path.join(root, 'packages', 'default'),
  path.join(root, 'packages', 'modes'),
  path.join(root, 'packages', 'clients'),
  path.join(root, 'packages', 'expo'),
  path.join(root, 'packages', 'utils'),
  path.join(root, 'layers'),
];
const dependencySections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const runtimeDependencySections = ['dependencies', 'peerDependencies', 'optionalDependencies'];
const expectedExamplePlugins = ['blog-writing', 'design', 'development', 'distribution', 'testing'];
const expectedPackageCount = 117; // 124 publishable packages less the seven tooling packages audited separately.
const forbiddenLockfileFragments = ['packages/mcp/', 'packages/foundation/', '/Users/'];
const toolingPackageDirectory = path.join(root, 'packages', 'tooling', 'vibe-lint-plugin-po-extension');
const toolingPackageName = '@agimon-ai/vibe-lint-plugin-po-extension';
// Repository-owned tooling packages are legal workspace targets even when the
// package audit scans only runtime package groups.
const additionalToolingPackageNames = [
  '@agimon-ai/vibe-lint-plugin-po-web',
  '@agimon-ai/vibe-lint-plugin-po-core',
  '@agimon-ai/vibe-lint-plugin-po-cli',
  '@agimon-ai/po-browse-tool',
  '@agimon-ai/po-logsink',
  '@agimon-ai/po-style-system-tooling',
];
const browseToolDirectory = path.join(root, 'packages', 'tooling', 'browse-tool');
const browseToolManifest = readJson(path.join(browseToolDirectory, 'package.json'));
if (browseToolManifest.private === true) fail('@agimon-ai/po-browse-tool must remain publishable');
// Owned packages that are deliberately kept off the registry. A name here must
// never be a runtime dependency of a released package: the release publishes
// the resolved `workspace:*` version, so a released package that points at an
// unreleased one ships a dependency npm cannot install.
const unreleasedOwnedPackageNames = new Set();
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function fail(message) {
  throw new Error(message);
}

function filesUnder(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(entryPath) : [entryPath];
  });
}

const packageDirectories = packageGroups
  .flatMap((group) => {
    if (path.basename(group) !== 'layers') {
      return fs
        .readdirSync(group, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(group, entry.name));
    }
    return fs.readdirSync(group, { withFileTypes: true }).flatMap((layer) => {
      if (!layer.isDirectory()) return [];
      const layerRoot = path.join(group, layer.name);
      return fs
        .readdirSync(layerRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(layerRoot, entry.name));
    });
  })
  .filter((directory) => fs.existsSync(path.join(directory, 'package.json')))
  .sort((left, right) => left.localeCompare(right));
const manifests = packageDirectories.map((directory) => readJson(path.join(directory, 'package.json')));
const ownedNames = new Set(manifests.map(({ name }) => name));
// The group a package sits in decides which edges it may take part in. `core`
// is the shared library set and the CLI host, `foundation` is the fixed
// extension and payload set every composition gets, and anything else is a
// feature a repository chooses.
const kindByGroup = {
  cli: 'core',
  core: 'core',
  hosts: 'core',
  foundations: 'foundation',
  utils: 'foundation',
  clients: 'client',
  // Expo config plugins exist only to configure native clients at prebuild.
  expo: 'client',
};

function packageKind(directory) {
  for (const [group, kind] of Object.entries(kindByGroup)) {
    if (directory.startsWith(path.join(root, 'packages', group) + path.sep)) return kind;
  }
  return 'selectable';
}

const packageRecords = packageDirectories.map((directory, index) => ({
  directory,
  manifest: manifests[index],
  kind: packageKind(directory),
}));
const packageByName = new Map(packageRecords.map((record) => [record.manifest.name, record]));
const toolingManifest = readJson(path.join(toolingPackageDirectory, 'package.json'));
const workspacePackageNames = new Set([...ownedNames, toolingPackageName, ...additionalToolingPackageNames]);

// Structural inventory only. A native declaration is not evidence of behavioral parity.
// Build po-build first: pnpm nx run @agimon-ai/po-build:build.
function createAuditLogger(output) {
  return {
    info(message) {
      return new Promise((resolve, reject) => {
        output.write(`${message}\n`, (error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

const logger = createAuditLogger(process.stdout);
if (process.argv.includes('--native-parity')) {
  const { scanExtensions, resolveTarget } = await import('../packages/core/po-build/dist/index.mjs');
  const key = (entry) =>
    JSON.stringify([
      entry.scope,
      entry.gates.map(({ kind, id }) => [kind, id]),
      entry.surface,
      entry.route.map((segment) => ('literal' in segment ? segment.literal : `[${segment.param.name}]`)),
      entry.name,
      entry.target ?? '',
    ]);
  const packages = packageRecords.flatMap(({ directory, manifest }) => {
    const graph = scanExtensions({ packageDir: directory });
    const web = resolveTarget(graph, 'web');
    if (web.contributions.length === 0) return [];
    const native = resolveTarget(graph, 'native');
    const counterparts = new Map(native.contributions.map(({ entry, field }) => [key(entry), { entry, field }]));
    return [
      {
        package: manifest.name,
        directory: path.relative(root, directory),
        notices: [...graph.notices, ...web.notices, ...native.notices],
        contributions: web.contributions.map(({ entry, field }) => {
          const counterpart = counterparts.get(key(entry));
          return {
            web: entry.file,
            scope: entry.scope,
            surface: entry.surface,
            webField: field,
            native: counterpart?.entry.file ?? null,
            nativeField: counterpart?.field ?? null,
            behavioralAcceptance: 'unverified',
          };
        }),
      },
    ];
  });
  const contributions = packages.flatMap((record) => record.contributions);
  const missing = contributions.filter((entry) => entry.native === null).length;
  await logger.info(
    JSON.stringify(
      {
        verification: 'source-only',
        summary: {
          packages: packages.length,
          web: contributions.length,
          nativeDeclarations: contributions.length - missing,
          missing,
        },
        packages,
      },
      null,
      2,
    ),
  );
  process.exit(process.argv.includes('--strict') && missing > 0 ? 1 : 0);
}
if (packageDirectories.length !== expectedPackageCount || ownedNames.size !== expectedPackageCount) {
  fail(
    `Expected exactly ${expectedPackageCount} Po packages, found ${packageDirectories.length} directories and ${ownedNames.size} names`,
  );
}
if (toolingManifest.name !== toolingPackageName || toolingManifest.private === true) {
  fail(`Expected one publishable tooling package named ${toolingPackageName}`);
}
for (const name of [toolingPackageName, ...additionalToolingPackageNames]) {
  if (!name.startsWith('@agimon-ai/vibe-lint-plugin-')) continue;
  const manifest = readJson(path.join(root, 'packages', 'tooling', path.basename(name), 'package.json'));
  if (manifest.name !== name || manifest.devDependencies?.['@agimon-ai/po-lint'] !== 'workspace:*') {
    fail(name + ' must develop against @agimon-ai/po-lint via workspace:*');
  }
  for (const section of dependencySections) {
    if (manifest[section]?.['@agimon-ai/vibe-lint'] !== undefined) fail(name + ' must use the workspace lint host');
  }
}

for (const [index, manifest] of manifests.entries()) {
  const owner = manifest.name ?? packageDirectories[index];
  if (unreleasedOwnedPackageNames.has(owner)) {
    if (manifest.private !== true) fail(`${owner} must remain private`);
  } else if (manifest.private === true) {
    fail(`${owner} must remain publishable`);
  }
  for (const section of dependencySections) {
    for (const [name, range] of Object.entries(manifest[section] ?? {})) {
      if (typeof range !== 'string') fail(`${owner} has a non-string ${section} range for ${name}`);
      if (range.startsWith('workspace:') && !workspacePackageNames.has(name)) {
        fail(`${owner} has an external workspace dependency on ${name}`);
      }
      if (/^(?:file:|link:|portal:|\.\.?\/|\/|[A-Za-z]:[\\/])/u.test(range)) {
        fail(`${owner} has a local-path ${section} dependency on ${name}: ${range}`);
      }
    }
  }
}

/**
 * npm renders `repository` and `bugs` as the "Repository" and "Report issues"
 * links on a package page. Without them a published package is a dead end: a
 * reader who arrives from npm has no route back to the source.
 */
const publishedRepositoryUrl = 'git+https://github.com/agimon-ai/po.git';
const publishedBugsUrl = 'https://github.com/agimon-ai/po/issues';

function auditPublishedMetadata(directory, manifest) {
  const owner = manifest.name ?? directory;
  const relativeDirectory = path.relative(root, directory);

  if (manifest.repository?.url !== publishedRepositoryUrl) {
    fail(`${owner} must declare repository.url ${publishedRepositoryUrl}`);
  }
  if (manifest.repository?.directory !== relativeDirectory) {
    fail(`${owner} must declare repository.directory ${relativeDirectory}`);
  }
  if (manifest.bugs?.url !== publishedBugsUrl) {
    fail(`${owner} must declare bugs.url ${publishedBugsUrl}`);
  }
  if (typeof manifest.author !== 'string' || manifest.author.length === 0) {
    fail(`${owner} must declare an author`);
  }
}

for (const { directory, manifest } of packageRecords) auditPublishedMetadata(directory, manifest);
auditPublishedMetadata(toolingPackageDirectory, toolingManifest);
auditPublishedMetadata(browseToolDirectory, browseToolManifest);

// Every runtime edge between owned packages, from manifests and source imports
// (static, type-only, re-export, literal import(), require). Any cycle fails.
const packageEdges = new Map(packageRecords.map(({ manifest }) => [manifest.name, new Map()]));
function addPackageEdge(ownerRecord, targetRecord, source) {
  if (ownerRecord.manifest.name === targetRecord.manifest.name) return;
  const edges = packageEdges.get(ownerRecord.manifest.name);
  if (!edges.has(targetRecord.manifest.name)) edges.set(targetRecord.manifest.name, source);
}

for (const ownerRecord of packageRecords) {
  for (const section of runtimeDependencySections) {
    for (const name of Object.keys(ownerRecord.manifest[section] ?? {})) {
      const targetRecord = packageByName.get(name);
      if (!targetRecord) continue;
      const optionalPeer = section === 'peerDependencies' && declaresOptional(ownerRecord.manifest, name);
      assertDispensableEdge(ownerRecord, targetRecord, `${section} in package.json`, optionalPeer);
      addPackageEdge(ownerRecord, targetRecord, `${section} in package.json`);
    }
  }

  // po-build writes generated/ entries (gitignored); scan them when present so codegen edges count too.
  const ownedFiles = ['src', 'generated'].flatMap((dir) => filesUnder(path.join(ownerRecord.directory, dir)));
  for (const sourceFile of ownedFiles) {
    if (!/\.[cm]?[jt]sx?$/u.test(sourceFile)) continue;
    const source = fs.readFileSync(sourceFile, 'utf8');
    const importPattern =
      /(?:(import\s+type\b[^'"]*from\s+|export\s+type\b[^'"]*from\s+)|(import\s*\(\s*)|from\s+|import\s*|require\s*\(\s*)['"](@agimon-ai\/po-[^'"]+)['"]/gu;
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[3];
      const targetRecord = [...packageByName.entries()]
        .sort(([left], [right]) => right.length - left.length)
        .find(([name]) => specifier === name || specifier.startsWith(`${name}/`))?.[1];
      if (targetRecord) {
        const optionalUse = match[1] !== undefined || match[2] !== undefined;
        assertDispensableEdge(ownerRecord, targetRecord, path.relative(root, sourceFile), optionalUse);
        addPackageEdge(ownerRecord, targetRecord, path.relative(root, sourceFile));
      }
    }
  }
}

{
  const state = new Map();
  const stack = [];
  const visit = (name) => {
    state.set(name, 'open');
    stack.push(name);
    for (const [target, source] of packageEdges.get(name)) {
      if (state.get(target) === 'open') {
        const cycle = [...stack.slice(stack.indexOf(target)), target];
        fail(`Workspace dependency cycle: ${cycle.join(' -> ')} (closing edge from ${source})`);
      }
      if (!state.has(target)) visit(target);
    }
    stack.pop();
    state.set(name, 'done');
  };
  for (const name of packageEdges.keys()) if (!state.has(name)) visit(name);
}

const internalRoot = path.join(root, 'internal');
const publicPackageDirectories = [
  ...packageDirectories,
  ...fs
    .readdirSync(path.join(root, 'packages', 'tooling'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, 'packages', 'tooling', entry.name))
    .filter((directory) => fs.existsSync(path.join(directory, 'package.json'))),
];
const allImportSpecifiers = /(?:from\s+|import\s*(?:\(\s*)?|require\s*\(\s*)['"]([^'"]+)['"]/gu;
for (const directory of publicPackageDirectories) {
  const manifest = readJson(path.join(directory, 'package.json'));
  const owner = manifest.name ?? path.relative(root, directory);
  for (const section of dependencySections) {
    for (const [name, range] of Object.entries(manifest[section] ?? {})) {
      if (name.startsWith('@agimon-internal/')) {
        fail(`Public package ${owner} must not depend on internal package ${name} in ${section}`);
      }
      if (typeof range === 'string' && /(?:^|[\\/])internal(?:[\\/]|$)/u.test(range)) {
        fail(`Public package ${owner} must not reference internal/ in ${section} (${name}: ${range})`);
      }
    }
  }
  for (const subdir of ['src', 'scripts']) {
    for (const sourceFile of filesUnder(path.join(directory, subdir))) {
      if (!/\.[cm]?[jt]sx?$/u.test(sourceFile)) continue;
      const source = fs.readFileSync(sourceFile, 'utf8');
      for (const match of source.matchAll(allImportSpecifiers)) {
        const specifier = match[1];
        if (specifier.startsWith('@agimon-internal/')) {
          fail(`Public source ${path.relative(root, sourceFile)} must not import ${specifier}`);
        }
        if (specifier.startsWith('.')) {
          const resolved = path.resolve(path.dirname(sourceFile), specifier);
          const relInternal = path.relative(internalRoot, resolved);
          if (relInternal === '' || (!relInternal.startsWith('..') && !path.isAbsolute(relInternal))) {
            fail(`Public source ${path.relative(root, sourceFile)} must not import internal path ${specifier}`);
          }
        } else if (specifier.startsWith('internal/')) {
          fail(`Public source ${path.relative(root, sourceFile)} must not import internal specifier ${specifier}`);
        }
      }
    }
  }
}

const nx = readJson(path.join(root, 'nx.json'));
const releaseProjects = nx.release?.groups?.alpha?.projects ?? [];
const releasedNames = new Set([
  ...[...ownedNames].filter((name) => !unreleasedOwnedPackageNames.has(name)),
  toolingPackageName,
  ...additionalToolingPackageNames,
]);
if (releaseProjects.length !== releasedNames.size || new Set(releaseProjects).size !== releasedNames.size) {
  fail(
    `Expected the alpha release group to contain ${releasedNames.size} unique projects, found ${releaseProjects.length}`,
  );
}
for (const name of releasedNames) if (!releaseProjects.includes(name)) fail(`Release group is missing ${name}`);
for (const name of releaseProjects)
  if (!releasedNames.has(name)) fail(`Release group includes non-owned package ${name}`);
for (const { manifest } of packageRecords) {
  if (!releasedNames.has(manifest.name)) continue;
  for (const section of runtimeDependencySections) {
    for (const name of Object.keys(manifest[section] ?? {})) {
      if (ownedNames.has(name) && !releasedNames.has(name)) {
        fail(`${manifest.name} is released but depends on the unreleased ${name} through ${section}`);
      }
    }
  }
}

const pluginsRoot = path.join(root, 'plugins');
const examplePlugins = fs
  .readdirSync(pluginsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
if (JSON.stringify(examplePlugins) !== JSON.stringify(expectedExamplePlugins)) {
  fail(`Expected example plugins ${expectedExamplePlugins.join(', ')}, found ${examplePlugins.join(', ')}`);
}
for (const pluginName of expectedExamplePlugins) {
  for (const manifestDirectory of ['.codex-plugin', '.claude-plugin']) {
    const manifestPath = path.join(pluginsRoot, pluginName, manifestDirectory, 'plugin.json');
    if (!fs.existsSync(manifestPath)) fail(`${pluginName} is missing ${manifestDirectory}/plugin.json`);
    if (readJson(manifestPath).name !== pluginName) {
      fail(`${path.relative(root, manifestPath)} must use the plugin name ${pluginName}`);
    }
  }
}
for (const excluded of [
  'packages/default/po-file-edit/tmp/claude-stop-hook.json',
  'packages/default/po-runner/tmp/claude-stop-hook.json',
]) {
  if (fs.existsSync(path.join(root, excluded))) fail(`Excluded temporary hook capture is present: ${excluded}`);
}

const lockfilePath = path.join(root, 'pnpm-lock.yaml');
if (fs.existsSync(lockfilePath)) {
  const lockfile = fs.readFileSync(lockfilePath, 'utf8');
  for (const fragment of forbiddenLockfileFragments) {
    if (lockfile.includes(fragment)) fail(`Lockfile contains forbidden local closure fragment: ${fragment}`);
  }
  if (/^\s+(?:specifier|version):\s+file:/mu.test(lockfile)) {
    fail('Lockfile contains a file-protocol dependency');
  }
  const workspacePackages = JSON.parse(
    execFileSync('pnpm', ['list', '-r', '--depth', '-1', '--json'], { cwd: root, encoding: 'utf8' }),
  );
  const workspacePaths = new Set(workspacePackages.map((entry) => entry.path));
  // Stripped checkouts retain private importers in the frozen workspace lockfile.
  // Only links between declared private importers may resolve to absent packages.
  const omitted = new Set();
  if (!fs.existsSync(path.join(root, 'internal'))) {
    for (const match of lockfile.matchAll(/^  (internal\/[\w/-]+):$/gmu)) {
      omitted.add(path.resolve(root, match[1]));
    }
  }
  let importer;
  let inImporters = false;
  for (const line of lockfile.split('\n')) {
    if (/^\S/u.test(line)) {
      inImporters = line === 'importers:';
      importer = undefined;
    }
    const importerKey = inImporters && /^ {2}([^ ]+):$/u.exec(line);
    if (importerKey) importer = importerKey[1];
    const link = /^\s+version:\s+link:(\S+)$/u.exec(line)?.[1];
    if (!link) continue;
    const target = importer && path.resolve(root, importer, link);
    const omittedLink = importer && omitted.has(path.resolve(root, importer)) && omitted.has(target);
    if (!importer || path.isAbsolute(link) || (!workspacePaths.has(target) && !omittedLink)) {
      fail(`Lockfile contains an external workspace link: ${link}`);
    }
  }
}

// Runner payloads are fetched from upstream releases rather than stored in the
// repository, so the audit verifies what landed instead of how it was stored.
// TARGETS is the same manifest scripts/fetch-runner-binaries.mjs installs from,
// so a payload version moves in one place.
let rmuxPayloadCount = 0;
let rtkPayloadCount = 0;

for (const target of TARGETS) {
  const isRmux = path.basename(target.package).startsWith('po-runner-rmux-');
  for (const [relative, expected] of Object.entries(target.files)) {
    const label = `${target.package}/vendor/${relative}`;
    const file = path.join(root, target.package, 'vendor', relative);
    if (!fs.existsSync(file)) fail(`Runner payload is missing: ${label}\n  Run: pnpm runner:fetch`);

    const content = fs.readFileSync(file);
    if (content.subarray(0, 64).toString('utf8').startsWith('version https://git-lfs.github.com/spec/v1')) {
      fail(`Runner payload is still an LFS pointer: ${label}`);
    }
    const actual = createHash('sha256').update(content).digest('hex');
    if (actual !== expected) {
      fail(`Runner payload checksum mismatch: ${label}\n  expected ${expected}\n  received ${actual}`);
    }
    if ((fs.statSync(file).mode & 0o111) === 0) fail(`Runner payload is not executable: ${label}`);

    if (isRmux) rmuxPayloadCount += 1;
    else rtkPayloadCount += 1;
  }
}

if (rmuxPayloadCount !== 12) fail(`Expected 12 RMUX vendor files, found ${rmuxPayloadCount}`);
if (rtkPayloadCount !== 4) fail(`Expected 4 RTK vendor files, found ${rtkPayloadCount}`);

await logger.info(
  `Workspace audit passed: ${ownedNames.size - unreleasedOwnedPackageNames.size} publishable runtime packages, ${unreleasedOwnedPackageNames.size} private host and client packages, ${additionalToolingPackageNames.length + 1} publishable tooling packages, dispensable feature closure, registry-only externals, 12 materialized RMUX payloads, and 4 materialized RTK payloads.`,
);
