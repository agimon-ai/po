import { execFileSync } from 'node:child_process';

import {
  archiveFilename,
  sha512Integrity,
  loadCandidateManifest,
  readVerifiedCandidateTarball,
} from '../packages/utils/po-runtime-bundle/scripts/catalog.mjs';
export { archiveFilename };
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { curatedLogo } from '../packages/tooling/vibe-lint-plugin-po-extension/src/rules/curatedLogo.ts';
export { curatedLogo, pluginLogo } from '../packages/tooling/vibe-lint-plugin-po-extension/src/rules/curatedLogo.ts';
import { listPublicPackages } from './list-packages.mjs';
import pluginCatalog from './po-plugin-catalog.json' with { type: 'json' };

export const PACKAGE_CATALOG_VERSION = 1;
export const PACKAGE_CATALOG_FILE = 'index.json';
const PO_PACKAGE_PREFIX = '@agimon-ai/po';
/** Workspace groups whose packages Po can install into its runtime. */
const CATALOG_GROUPS = [
  'packages/cli/',
  'packages/core/',
  'packages/foundations/',
  'packages/hosts/',
  'packages/default/',
  'packages/modes/',
  'packages/utils/',
  'layers/',
];
/** Feature groups: the catalogue's `install` list, what Po installs out of the box. */
const FEATURE_GROUPS = ['packages/default/', 'packages/modes/', 'layers/'];
// Desktop builds install these layers; untargeted registry catalogues keep them opt-in.
const DESKTOP_FEATURES = new Set(['@agimon-ai/po-template-3d']);
// These client packages also ship in Po's default runtime payload.
const DEFAULT_CLIENT_PAYLOADS = new Set(['@agimon-ai/po-identity']);
// Tooling packages imported at runtime by core/extension packages (bundled in desktop catalog, never a default feature).
const RUNTIME_TOOLING_PAYLOADS = new Set(['@agimon-ai/po-logsink']);
const PLATFORM_PACKAGE_SUFFIX = /-(darwin|linux)-(arm64|x64)$/u;
/** Deployment tools are not installed into a Po runtime. */
const BUILD_ONLY_PACKAGES = new Set([
  '@agimon-ai/po-cloudflare',
  '@agimon-ai/po-cloudflare-kit',
  '@agimon-ai/po-runtime-bundle',
]);
// Use the workspace's existing compiler API and YAML parser. Only parse data, never load plugin modules.
const ts = createRequire(new URL('../packages/tooling/vibe-lint-plugin-po-extension/package.json', import.meta.url))(
  'typescript',
);
const yaml = createRequire(new URL('../packages/core/po-core/package.json', import.meta.url))('yaml');
const text = (value) =>
  typeof value === 'string' && value.trim() && value.length <= 1024 && !/[<>\p{Cc}]/u.test(value)
    ? value.trim()
    : undefined;

function source(root, file) {
  const absolute = path.resolve(root, file);
  if (!absolute.startsWith(root + path.sep) || fs.realpathSync(absolute) !== absolute)
    throw new Error('Uncontained source');
  return fs.readFileSync(absolute, 'utf8');
}
function syntax(root, file) {
  const tree = ts.createSourceFile(file, source(root, file), ts.ScriptTarget.Latest);
  if (tree.parseDiagnostics.length) throw new Error('Invalid declaration');
  return tree;
}
function visit(node, callback) {
  callback(node);
  ts.forEachChild(node, (child) => visit(child, callback));
}
const routes = (root, kind) => fs.globSync('src/extensions/**/' + kind + '/*.server.ts', { cwd: root }).sort();
function skills(root, packageName) {
  const result = [];
  for (const file of [
    ...routes(root, 'resource'),
    ...fs.globSync('src/extensions/**/skill/*.mcp.ts', { cwd: root }).sort(),
  ]) {
    const id = path.basename(file).replace(/\.(?:server|mcp)\.ts$/u, '');
    const relative = 'src/prompts/' + id + '/SKILL.md';
    let indexed = false;
    const tree = syntax(root, file);
    if (
      !tree.statements.some(
        (node) =>
          ts.isExportAssignment(node) &&
          ts.isCallExpression(node.expression) &&
          ['definePackageResource', 'defineMcpSkill'].includes(node.expression.expression.text),
      )
    )
      continue;
    visit(tree, (node) => {
      if (ts.isStringLiteral(node) && node.text === relative) indexed = true;
    });
    if (indexed) {
      const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(source(root, relative));
      if (!header) return undefined;
      const data = yaml.parse(header[1], { maxAliasCount: 0 });
      const description = text(data?.description);
      if (!description || data.name !== id || !/^[a-z0-9-]{1,64}$/u.test(id)) return undefined;
      result.push({ packageName, name: data.name, description });
    }
  }
  return result;
}
// Read declaration strings as syntax only. Never import or evaluate a plugin to build the catalog.
function staticString(tree, value) {
  if (value && ts.isIdentifier(value)) {
    for (const statement of tree.statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      const item = statement.declarationList.declarations.find((d) => d.name.text === value.text);
      if (item) return item.initializer && ts.isStringLiteralLike(item.initializer) ? item.initializer.text : undefined;
    }
  }
  return value && ts.isStringLiteralLike(value) ? value.text : undefined;
}

function namespaceDocs(tree, node, name) {
  const field = (key) => staticString(tree, node.properties.find((p) => p.name?.text === key)?.initializer);
  const description = text(field('summary'));
  const result = description ? { description } : {};
  const declarations = field('declarations');
  if (!declarations || !name) return result;
  const api = ts.createSourceFile('namespace.d.ts', declarations, ts.ScriptTarget.Latest);
  if (api.parseDiagnostics.length) return result;
  const operations = [];
  for (const statement of api.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const item of statement.declarationList.declarations) {
      if (item.name.text !== name || !item.type || !ts.isTypeLiteralNode(item.type)) continue;
      for (const member of item.type.members) {
        if (!ts.isMethodSignature(member)) continue;
        const method = text(member.name.text);
        const comment = member.jsDoc?.[0]?.comment;
        const detail = typeof comment === 'string' && text(comment.replace(/\s+/gu, ' '));
        if (method && detail) operations.push({ name: method, description: detail });
      }
    }
  }
  if (operations.length && operations.length <= 256) result.operations = operations;
  return result;
}

// Direct tools are bound at runtime. Only enrich a matching first-party route, never infer a tool from this table.
const directToolDescriptions = new Map(
  [
    ['po-image-gen/imagegen', 'Generate or edit images with your ChatGPT sign-in.'],
    ['po-team/intercom', 'Send messages and questions to members of the current team.'],
    ['po-team/subagent', 'Find, start, steer and stop subagents or check their progress.'],
    ['po-git/runWorktree', 'Run work in an isolated Git worktree.'],
    ['po-calendar/calendar-cancel', 'Cancel a scheduled calendar event.'],
    ['po-calendar/calendar-list', 'List scheduled calendar events.'],
    ['po-calendar/calendar-schedule', 'Schedule a prompt or action for a future time.'],
    ['po-calendar/calendar-update', 'Change an existing calendar event.'],
    ['po-calendar/loop-list', 'List recurring prompts.'],
    ['po-calendar/loop-start', 'Start a recurring prompt.'],
    ['po-calendar/loop-stop', 'Stop a recurring prompt.'],
    ['po-task/task', 'Track tasks, update progress and delegate work.'],
    ['po-user-feedback/askUserQuestion', 'Ask a structured question and receive the answer later.'],
    ['po-user-feedback/feedback-withdraw', 'Withdraw a pending question.'],
    ['po-web-search/webRun', 'Search the web and open sources.'],
    ['po-workflow/launch-workflow', 'Start a workflow with the selected inputs.'],
    ['po-workflow/list-workflows', 'List available workflows.'],
    ['po-workflow/workflow-delete-definition', 'Delete a stored workflow definition without changing run history.'],
    ['po-workflow/workflow-requirements', 'Check roles and eligible profiles before assigning work.'],
    ['po-workflow/workflow-run', 'Inspect or control a workflow run owned by the session.'],
    ['po-workflow/workflow-tools', 'Validate workflows, inspect failed runs and recover work.'],
  ].map(([key, description]) => ['@agimon-ai/' + key, description]),
);

function tools(root, packageName) {
  const result = [];
  for (const file of routes(root, 'tool')) {
    const name = text(path.basename(file, '.server.ts'));
    if (
      !name ||
      !syntax(root, file).statements.some(
        (node) =>
          ts.isExportAssignment(node) &&
          ts.isCallExpression(node.expression) &&
          ['defineServerTool', 'defineContribution'].includes(node.expression.expression.text),
      )
    )
      return undefined;
    const description = directToolDescriptions.get(packageName + '/' + name);
    result.push({ packageName, name, kind: 'tool', ...(description ? { description } : {}) });
  }
  const namespaces = new Map();
  for (const file of fs.globSync('src/services/*Namespace/index.ts', { cwd: root }).sort()) {
    const members = new Set();
    let name;
    let declaration;
    const tree = syntax(root, file);
    visit(tree, (node) => {
      if (
        ts.isObjectLiteralExpression(node) &&
        node.properties.some((p) => p.name?.text === 'bind') &&
        node.properties.some((p) => p.name?.text === 'declarations')
      ) {
        declaration = node;
        const value = node.properties.find((p) => p.name?.text === 'name')?.initializer;
        if (value && ts.isStringLiteral(value)) name = text(value.text);
        else if (value && ts.isIdentifier(value) && /^[A-Z_]+_NAMESPACE$/u.test(value.text)) {
          const base = path.basename(path.dirname(file), 'Namespace');
          visit(syntax(root, 'src/constants/' + base + '.ts'), (declaration) => {
            if (
              ts.isVariableDeclaration(declaration) &&
              declaration.name.text === value.text &&
              declaration.initializer &&
              ts.isStringLiteral(declaration.initializer)
            )
              name = text(declaration.initializer.text);
          });
        }
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) &&
        node.left.expression.text === 'members'
      )
        members.add(node.left.name.text);
    });
    if (!name || members.size > 256) return undefined;
    namespaces.set(name, {
      packageName,
      name,
      kind: 'namespace',
      ...namespaceDocs(tree, declaration, name),
      ...(members.size ? { members: [...members].sort((a, b) => a.localeCompare(b, 'en')) } : {}),
    });
  }
  return [...result, ...namespaces.values()];
}

export function catalogMetadata(entries) {
  const result = {};
  const authors = entries.map(({ author }) =>
    text(typeof author === 'string' ? author.replace(/\s*(?:<[^>]*>)?\s*(?:\([^)]*\))?\s*$/u, '') : author?.name),
  );
  if (authors[0] && new Set(authors).size === 1) result.developer = authors[0];
  for (const [field, extract] of Object.entries({ tools, skills })) {
    const lists = entries.map((entry) => {
      try {
        return fs.existsSync(path.join(entry.root, 'src'))
          ? extract(fs.realpathSync(entry.root), entry.name)
          : undefined;
      } catch {
        // An unreadable declaration means unknown, not a verified empty list.
        return undefined;
      }
    });
    if (lists.every(Array.isArray) && lists.flat().length <= 256) result[field] = lists.flat();
  }
  return result;
}
/**
 * Public first-party packages the catalogue pins, sorted by name.
 *
 * A platform package is kept only when it matches `target`; without a target none is
 * kept, because a registry catalogue serves every platform and the owning package
 * already selects its platform payload through optional dependencies.
 */
export function catalogPackages(root, { target } = {}) {
  return listPublicPackages(root)
    .flatMap(({ directory, manifest }) => {
      const relative = `${path.relative(root, directory).split(path.sep).join('/')}/`;
      const defaultClientPayload =
        relative.startsWith('packages/clients/') && DEFAULT_CLIENT_PAYLOADS.has(manifest.name);
      const runtimeToolingPayload =
        relative.startsWith('packages/tooling/') && RUNTIME_TOOLING_PAYLOADS.has(manifest.name);
      if (
        !defaultClientPayload &&
        !runtimeToolingPayload &&
        !CATALOG_GROUPS.some((group) => relative.startsWith(group))
      )
        return [];
      if (typeof manifest.name !== 'string' || !manifest.name.startsWith(PO_PACKAGE_PREFIX)) return [];
      if (BUILD_ONLY_PACKAGES.has(manifest.name)) return [];
      const platform = manifest.name.match(PLATFORM_PACKAGE_SUFFIX);
      if (platform && `${platform[1]}-${platform[2]}` !== target) return [];
      return [
        {
          name: manifest.name,
          version: manifest.version,
          author: manifest.author,
          root: directory,
          feature:
            (target !== undefined || !DESKTOP_FEATURES.has(manifest.name)) &&
            (defaultClientPayload || FEATURE_GROUPS.some((group) => relative.startsWith(group))),
          files: Array.isArray(manifest.files) ? manifest.files : [],
          ...(manifest.poPlugin?.logo !== undefined ? { logo: manifest.poPlugin.logo } : {}),
          dependencies: [
            ...Object.keys(manifest.dependencies ?? {}),
            ...Object.keys(manifest.optionalDependencies ?? {}),
          ],
        },
      ];
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

function packArchive(entry, outDir) {
  // Lifecycle scripts can write to stdout before pnpm's JSON result.
  const filename = archiveFilename(entry);
  const archive = path.join(outDir, filename);
  execFileSync('pnpm', ['pack', '--out', archive, '--silent'], { cwd: entry.root, stdio: 'inherit' });
  if (!fs.existsSync(archive)) throw new Error(`pnpm pack returned no archive for ${entry.name}.`);
  return filename;
}

function localPackageIntegrity(entry) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-catalog-integrity-'));
  try {
    const archive = packArchive(entry, directory);
    return sha512Integrity(fs.readFileSync(path.join(directory, archive)));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function publishedPackageIntegrity(entry, allowMissing) {
  const spec = `${entry.name}@${entry.version}`;
  let output;
  try {
    output = execFileSync(
      'npm',
      ['view', spec, 'dist', '--json', '--registry=https://registry.npmjs.org/', '--prefer-online'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (error) {
    // npm emits a JSON error on stdout with --json. Only an absent version permits local packing.
    if (allowMissing && error.stdout && JSON.parse(error.stdout).error?.code === 'E404') return undefined;
    throw error;
  }
  const integrity = JSON.parse(output || '{}')?.integrity;
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity ?? '')) {
    throw new Error(`Missing published SHA-512 integrity: ${spec}`);
  }
  return integrity;
}
/**
 * Writes `<outDir>/index.json` (or `<outDir>/<file>`), the catalogue Po's runtime installer reads.
 *
 * Every entry pins `version`; with `archives` each package is also packed beside the
 * catalogue and its entry names the `archive`, which takes precedence over the registry.
 */
export function writePackageCatalog({
  root,
  outDir,
  target,
  archives = false,
  tarballDir,
  registryIntegrity = false,
  localIntegrity = false,
  file = PACKAGE_CATALOG_FILE,
}) {
  const entries = catalogPackages(root, { target });
  const resolvedTarballDir = tarballDir ? path.resolve(tarballDir) : undefined;
  const candidateManifest = resolvedTarballDir ? loadCandidateManifest(resolvedTarballDir) : null;
  if (archives && !resolvedTarballDir) {
    for (const entry of entries) {
      if (entry.files.includes('dist') && !fs.existsSync(path.join(entry.root, 'dist'))) {
        throw new Error(`Build ${entry.name} before packing the Po package catalogue.`);
      }
    }
  }
  fs.mkdirSync(outDir, { recursive: true });
  const names = new Set(entries.map((entry) => entry.name));
  const packages = {};
  const candidateIntegrities = new Map();
  for (const entry of entries) {
    let archive;
    if (archives && resolvedTarballDir) {
      const candidate = readVerifiedCandidateTarball(entry, resolvedTarballDir, candidateManifest);
      fs.copyFileSync(candidate.sourcePath, path.join(outDir, candidate.filename));
      candidateIntegrities.set(entry.name, candidate.integrity);
      archive = candidate.filename;
    } else if (archives) {
      archive = packArchive(entry, outDir);
    }
    packages[entry.name] = {
      ...(archive ? { archive } : {}),
      version: entry.version,
      dependencies: entry.dependencies.filter((dependency) => names.has(dependency)).sort(),
    };
  }
  // Source metadata is never trusted for pins. Release bytes or the published registry supply them.
  const layers = pluginCatalog.layers.map((layer) => ({
    ...layer,
    packages: layer.packages.map(({ name }) => ({ name })),
  }));
  // Cards list their packages in po-plugin-catalog.json; the folder a package sits in is not a card.
  for (const layer of layers) {
    const members = [];
    for (const member of layer.packages) {
      const entry = entries.find((entry) => entry.name === member.name);
      if (!entry) throw new Error(`Curated package is not in the release: ${member.name}`);
      member.version = entry.version;
      members.push(entry);
      const archive = packages[member.name].archive;
      if (archive) {
        member.integrity =
          candidateIntegrities.get(member.name) ?? sha512Integrity(fs.readFileSync(path.join(outDir, archive)));
      } else if (resolvedTarballDir) {
        member.integrity = readVerifiedCandidateTarball(entry, resolvedTarballDir, candidateManifest).integrity;
      } else if (registryIntegrity || localIntegrity) {
        const published = registryIntegrity ? publishedPackageIntegrity(entry, localIntegrity) : undefined;
        member.integrity = published ?? localPackageIntegrity(entry);
      }
    }
    layer.logo = curatedLogo(members);
    Object.assign(layer, catalogMetadata(members));
    if (layer.requirements && (layer.requirements.length > 64 || !layer.requirements.every(text)))
      throw new Error('Invalid requirements for ' + layer.id);
  }
  const catalog = {
    version: PACKAGE_CATALOG_VERSION,
    pluginCatalog: { ...pluginCatalog, layers },
    packages,
    install: entries.filter((entry) => entry.feature).map((entry) => entry.name),
  };
  fs.writeFileSync(path.join(outDir, file), `${JSON.stringify(catalog, null, 2)}\n`);
  return catalog;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {
    positionals: [outDir, file = PACKAGE_CATALOG_FILE],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      'prefer-registry': { type: 'boolean' },
      'tarball-dir': { type: 'string' },
    },
  });
  if (!outDir)
    throw new Error(
      'Usage: node scripts/po-package-catalog.mjs <output directory> [file name] [--prefer-registry | --tarball-dir <dir>]',
    );
  if (path.basename(file) !== file) throw new Error('The catalogue file name must not contain a directory.');
  const catalog = writePackageCatalog({
    root: process.cwd(),
    outDir: path.resolve(outDir),
    tarballDir: values['tarball-dir'],
    localIntegrity: !values['tarball-dir'],
    registryIntegrity: Boolean(values['prefer-registry']) && !values['tarball-dir'],
    file,
  });
  console.log(
    `Wrote ${Object.keys(catalog.packages).length} pinned packages (${catalog.install.length} installed by default) to ${path.join(outDir, file)}`,
  );
}
