// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import fs from 'node:fs';
import path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition, VibeLintPlugin } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { moduleReference } from './moduleReference';
import { coreDiBoundary } from './rules/coreDiBoundary';

export { coreDiBoundary };

const folders = new Set([
  'systems',
  'services',
  'types',
  'dataTypes',
  'schemas',
  'models',
  'constants',
  'extensions',
  'pi',
  'server',
  'web',
  'testing',
  'exports',
]);
const runtimeDependencies = new Set([
  '@agimon-ai/po-core',
  '@agimon-ai/po-logsink',
  // Leaf packages split out of po-core; they never import po-core back.
  '@agimon-ai/po-agent',
  '@agimon-ai/po-contract',
  '@agimon-ai/po-di',
  '@agimon-ai/po-mesh',
  '@agimon-ai/po-persist',
  '@agimon-ai/po-provider',
  '@agimon-ai/po-transport',
  // Zero-dependency palette and tokens, shared by web, native and server-rendered pages.
  '@agimon-ai/po-theme',
  '@agimon-ai/po-web-security',
]);
/** The upstream durable runtime Po replaced with po-agent and po-persist; any import of it is refused. */
const REMOVED_DURABLE = /^@earendil-works\/pi-durable(?:\/|$)/;
const PI_TELEMETRY = '@earendil-works/pi-telemetry';
const RETIRED_TELEMETRY = /^@earendil-works\/pi-telemetry(?:\/|$)/;

export const noPiTelemetry: RuleDefinition = {
  preflight: true,
  rule: 'Do not add direct Pi telemetry imports or dependencies',
  rationale: 'Po uses host-owned Effect observability; direct Pi telemetry references are forbidden.',
  check(filePath, configRoot) {
    const relative = path.relative(configRoot, filePath);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
    const manifest = path.basename(filePath) === 'package.json';
    if ((!manifest && !/\.[cm]?[jt]sx?$/.test(filePath)) || !fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, 'utf8');
    const problems = new Set<string>();
    if (manifest) {
      const data = JSON.parse(content) as Record<string, Record<string, unknown> | undefined>;
      for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const [name, version] of Object.entries(data[section] ?? {})) {
          const alias =
            typeof version === 'string' &&
            (version === `npm:${PI_TELEMETRY}` || version.startsWith(`npm:${PI_TELEMETRY}@`));
          if (!RETIRED_TELEMETRY.test(name) && !alias) continue;
          problems.add(`Direct Pi telemetry dependency in ${section}: ${name}`);
        }
      }
    } else {
      const source = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        const reference = moduleReference(node);
        if (reference && ts.isStringLiteralLike(reference) && RETIRED_TELEMETRY.test(reference.text)) {
          problems.add(`Direct Pi telemetry reference: ${reference.text}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    return problems.size ? `${[...problems].join('; ')}. Use host-owned Effect observability.` : null;
  },
};

const AGENT_PACKAGE = '@agimon-ai/po-agent';
const PERSIST_PACKAGE = '@agimon-ai/po-persist';
/** Packages whose value imports are allowlisted per entry point. */
const MESH_PACKAGE = '@agimon-ai/po-mesh';
const GUARDED_PACKAGES = [AGENT_PACKAGE, PERSIST_PACKAGE, MESH_PACKAGE];
/** Where each guarded entry point may be value-imported: portable entries anywhere, host bindings stay behind IoC. */
const VALUE_IMPORTS: Readonly<Record<string, RegExp>> = {
  [`${MESH_PACKAGE}/federation`]: /^src\/(?:exports|schemas)\//,
  [AGENT_PACKAGE]: /^src\//,
  [`${AGENT_PACKAGE}/sessionFormat`]: /^src\//,
  [`${AGENT_PACKAGE}/env`]: /^src\//,
  [`${AGENT_PACKAGE}/images`]: /^src\//,
  [`${AGENT_PACKAGE}/modelFallback`]: /^src\//,
  [`${AGENT_PACKAGE}/sessionFiles`]: /^src\//,
  [`${AGENT_PACKAGE}/tokenCount`]: /^src\//,
  [`${AGENT_PACKAGE}/tokenEstimate`]: /^src\//,
  // The Worker's Photon resizer: a wasm module import, chosen at build time by providerImages/index.edge.ts.
  [`${AGENT_PACKAGE}/images/cloudflare`]: /^src\/services\/providerImages\//,
  [PERSIST_PACKAGE]: /^src\//,
  [`${PERSIST_PACKAGE}/history`]: /^src\//,
  [`${PERSIST_PACKAGE}/sqlite`]: /^src\//,
  // Pure workspace record codec; the public history surface re-exports it rather than keeping a copy.
  [`${PERSIST_PACKAGE}/workspaceRecords`]: /^src\/exports\//,
};
/** Standalone CLI bin folders explicitly permitted under po-core-architecture. */
const STANDALONE_BIN_PACKAGES = new Set(['@agimon-ai/po-sparo']);

function isPermittedStandaloneBin(configRoot: string, relative: string): boolean {
  if (!relative.startsWith('src/bin/')) return false;
  if (!configRoot.replaceAll(path.sep, '/').endsWith('/packages/utils/po-sparo')) return false;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(configRoot, 'package.json'), 'utf8')) as { name?: unknown };
    return typeof manifest.name === 'string' && STANDALONE_BIN_PACKAGES.has(manifest.name);
  } catch {
    return false;
  }
}

/** Packages whose definition helpers place Po durable features. */
const DEFINITION_PACKAGES = new Set([AGENT_PACKAGE]);
export const architecture: RuleDefinition = {
  preflight: true,
  rule: 'Keep Po core ownership explicit in folders, imports, and package exports',
  rationale:
    'Core owns reusable runtime logic. CLI builders and composition select and wire features. Feature-specific policies remain in their owning packages.',
  check(filePath, configRoot) {
    if (!fs.existsSync(filePath)) return null;
    const relative = path.relative(configRoot, filePath).replaceAll(path.sep, '/');
    const problems: string[] = [];
    if (
      relative.startsWith('src/') &&
      !folders.has(relative.split('/')[1]!) &&
      !isPermittedStandaloneBin(configRoot, relative)
    )
      problems.push(`Unsupported source folder: ${relative}`);
    if (relative.startsWith('src/') && /\.[cm]?tsx?$/.test(relative)) {
      const source = ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteralLike(node.moduleSpecifier)
        ) {
          const reference = node.moduleSpecifier.text;
          const dependency = reference.match(/^@agimon-ai\/po(?:-[^/]+)?/)?.[0];
          if (dependency && !runtimeDependencies.has(dependency)) problems.push(`Downstream dependency: ${dependency}`);
          if (/po-(?:extension-contracts|web-contracts|kernel)(?:\/|$)/.test(reference))
            problems.push(`Removed package: ${reference}`);
          if (reference.includes('/src/')) problems.push(`Import a package capability export: ${reference}`);
          if (REMOVED_DURABLE.test(reference))
            problems.push(`Removed package: ${reference}; use @agimon-ai/po-agent or @agimon-ai/po-persist`);
          const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
          const guarded = GUARDED_PACKAGES.some((name) => reference === name || reference.startsWith(`${name}/`));
          if (
            guarded &&
            (!typeOnly || reference === MESH_PACKAGE || reference.startsWith(`${MESH_PACKAGE}/`)) &&
            !VALUE_IMPORTS[reference]?.test(relative)
          )
            problems.push(`${reference} is not allowed here; reach host bindings through the IoC platform`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    if (relative === 'package.json') {
      const manifest = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies'])
        for (const dependency of Object.keys((manifest[section] ?? {}) as object))
          if (dependency.startsWith('@agimon-ai/po') && !runtimeDependencies.has(dependency))
            problems.push(`Downstream dependency: ${dependency}`);
    }
    return problems.length ? [...new Set(problems)].join('\n') : null;
  },
};

/** Lowercase dotted segments under `po.`; po-agent reserves `pi.` for its own kinds. */
const KIND = /^po\.[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
/** The one file inside a `src/services/durable<Feature>/` folder that may hold each po-agent definition. */
const DEFINITION_FILES: Readonly<Record<string, string>> = {
  defineDoc: 'docs.ts',
  defineDocFamily: 'docs.ts',
  definePluginDoc: 'docs.ts',
  definePluginDocFamily: 'docs.ts',
  defineEntry: 'entries.ts',
  defineTask: 'tasks.ts',
  defineExtension: 'extension.ts',
  defineTool: 'extension.ts',
  hook: 'extension.ts',
  section: 'extension.ts',
  wrapTool: 'extension.ts',
  wrapSection: 'extension.ts',
};
/** The Harness composition installs Po's own hooks inline (split out of directHarnessRuntime.ts); every other extension piece has a feature folder. */
const HARNESS_COMPOSITION = 'src/server/directHarnessRuntimeInstall.ts';
const DURABLE_FILE = /^src\/services\/durable[A-Z][A-Za-z0-9]*\/([^/]+)$/;
const PLUGIN_DOC_DEFINITIONS = new Set(['definePluginDoc', 'definePluginDocFamily']);
const PLUGIN_KIND_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;

/** The kind prefix of a layers/* package (its name without the npm scope), or undefined outside layers/. */
function layerDocPrefix(configRoot: string): string | undefined {
  if (!configRoot.replaceAll(path.sep, '/').includes('/layers/')) return undefined;
  try {
    const name = (JSON.parse(fs.readFileSync(path.join(configRoot, 'package.json'), 'utf8')) as { name?: unknown })
      .name;
    return typeof name === 'string' ? name.slice(name.indexOf('/') + 1) : undefined;
  } catch {
    return undefined;
  }
}

/** The literal kind (or extension name) a definition call declares, when it is written inline. */
function declaredKind(definition: string, call: ts.CallExpression): string | undefined {
  const [first] = call.arguments;
  if (!first) return undefined;
  if (definition === 'defineEntry') return ts.isStringLiteralLike(first) ? first.text : undefined;
  const key =
    definition === 'defineExtension'
      ? 'name'
      : ['defineDoc', 'defineDocFamily', 'definePluginDoc', 'definePluginDocFamily', 'defineTask'].includes(definition)
        ? 'kind'
        : undefined;
  if (!key || !ts.isObjectLiteralExpression(first)) return undefined;
  for (const property of first.properties)
    if (
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      property.name.text === key &&
      ts.isStringLiteralLike(property.initializer)
    )
      return property.initializer.text;
  return undefined;
}

export const durableFeatures: RuleDefinition = {
  preflight: true,
  rule: 'Po features built on po-agent live in src/services/durable<Feature>/, one file per definition kind, with po.* kind names; layers/* packages may define <pkg>.* documents with definePluginDoc',
  rationale:
    'A kind found in storage or a hook found at runtime should lead to one predictable file. docs.ts holds defineDoc/defineDocFamily, entries.ts defineEntry, tasks.ts defineTask, and extension.ts defineExtension, defineTool, hook, section, wrapTool and wrapSection.',
  check(filePath, configRoot) {
    const relative = path.relative(configRoot, filePath).replaceAll(path.sep, '/');
    if (!relative.startsWith('src/') || !/\.[cm]?tsx?$/.test(relative) || !fs.existsSync(filePath)) return null;
    const source = ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
    // Local name to po-agent export name, for value imports of the definition helpers only.
    const imported = new Map<string, string>();
    for (const statement of source.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteralLike(statement.moduleSpecifier) ||
        !DEFINITION_PACKAGES.has(statement.moduleSpecifier.text) ||
        statement.importClause?.isTypeOnly
      )
        continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings))
        for (const element of bindings.elements) {
          const name = (element.propertyName ?? element.name).text;
          if (!element.isTypeOnly && DEFINITION_FILES[name]) imported.set(element.name.text, name);
        }
    }
    if (!imported.size) return null;
    const home = relative.match(DURABLE_FILE)?.[1];
    const layerPrefix = layerDocPrefix(configRoot);
    const problems: string[] = [];
    const visit = (node: ts.Node): void => {
      const definition =
        ts.isCallExpression(node) && ts.isIdentifier(node.expression) ? imported.get(node.expression.text) : undefined;
      if (definition && ts.isCallExpression(node)) {
        const file = DEFINITION_FILES[definition]!;
        // A layers/* package defines its own <pkg>.* session documents through definePluginDoc, anywhere in src/.
        if (layerPrefix !== undefined && PLUGIN_DOC_DEFINITIONS.has(definition)) {
          const kind = declaredKind(definition, node);
          const own =
            kind !== undefined &&
            kind.startsWith(`${layerPrefix}.`) &&
            PLUGIN_KIND_NAME.test(kind.slice(layerPrefix.length + 1));
          if (kind !== undefined && !own)
            problems.push(`Kind "${kind}" must be ${layerPrefix}.<name>[.<name>]: lowercase, dot-separated`);
          ts.forEachChild(node, visit);
          return;
        }
        if (home !== file && !(file === 'extension.ts' && relative === HARNESS_COMPOSITION))
          problems.push(`${definition} belongs in src/services/durable<Feature>/${file}`);
        const kind = declaredKind(definition, node);
        if (kind !== undefined && !KIND.test(kind))
          problems.push(`Kind "${kind}" must be po.<feature>[.<name>]: lowercase, dot-separated, never pi.*`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return problems.length ? [...new Set(problems)].join('\n') : null;
  },
};

export const plugin: VibeLintPlugin = {
  name: 'po-core',
  rules: {
    'po-core-architecture': architecture,
    'po-core-di-boundary': coreDiBoundary,
    'po-core-durable-features': durableFeatures,
    'no-pi-telemetry': noPiTelemetry,
  },
  patterns: {
    ownership: { description: architecture.rule, includes: ['src/**/*.ts', 'package.json'] },
    'durable-features': { description: durableFeatures.rule, includes: ['src/services/durable*/**/*.ts'] },
  },
  configs: {
    recommended: {
      rules: { 'po-core-architecture': 'error', 'po-core-durable-features': 'error', 'po-core-di-boundary': 'error' },
    },
  },
};
export default plugin;
