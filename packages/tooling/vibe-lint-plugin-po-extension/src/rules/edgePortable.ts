// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import { builtinModules } from 'node:module';
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { formatBuiltinGuidance } from './builtinGuidance.js';
import { projectPath, readPackageManifest } from './manifestEntries.js';

/**
 * Node modules that reach a host capability (files, processes, sockets,
 * databases, threads, terminals, the module loader). An edge runtime has none
 * of them. The Effect plugin rule checks this narrower subset; shared runtime
 * code below also rejects builtins that would require a compatibility shim.
 */
const HOST_CAPABILITY_MODULES = new Set([
  'fs',
  'os',
  'child_process',
  'http',
  'https',
  'net',
  'worker_threads',
  'readline',
  'module',
]);
/** Only reachable through the node: scheme; a bare `sqlite` is an unrelated npm package. */
const PREFIX_ONLY_HOST_CAPABILITY_MODULES = new Set(['sqlite']);
const NODE_SCHEME = 'node:';
/**
 * Packages whose runtime needs a Node host, matching the edge build's BANNED_PACKAGES in
 * packages/cli/po-cloudflare/edgeBuild.ts. A subpath of a listed entry is banned too.
 */
export const NODE_ONLY_PACKAGES = [
  '@earendil-works/pi-coding-agent',
  '@agimon-ai/po-pi-extension',
  '@agimon-ai/po-host-node',
  '@agimon-ai/po-provider/piRuntime',
  '@agimon-ai/po-provider/codex',
  '@agimon-ai/po-web-security/nodeSealedChannel',
  'better-sqlite3',
  'drizzle-kit',
  'sqlite3',
  'pg-native',
  'pg',
  '@libsql/client',
  'sharp',
] as const;

// Platform packages must stay behind bindings even when the bundler leaves them external.
export const PLATFORM_PACKAGES = [
  '@effect/platform-node',
  '@effect/platform-node-shared',
  '@modelcontextprotocol/node',
  '@modelcontextprotocol/server/stdio',
  '@modelcontextprotocol/sdk/server/stdio.js',
  '@modelcontextprotocol/sdk/client/stdio.js',
  'electron',
  'node-pty',
  'ws',
  'undici',
  'fs-extra',
] as const;

export const PORTABLE_NODE = new Set([
  'async_hooks',
  'buffer',
  'crypto',
  'dns/promises',
  'events',
  'path',
  'stream',
  'string_decoder',
  'timers',
  'url',
  'util',
  'zlib',
]);
export const VIRTUAL_WORKER_ALIASES = [
  'virtual:po-worker-crypto',
  'virtual:po-worker-async-context',
  'virtual:po-worker-sha256',
  'virtual:po-worker-buffer',
  'virtual:po-worker-path',
  'virtual:po-worker-bindings',
  'virtual:po-worker-identity',
  'virtual:po-worker-spreadsheet',
] as const;
const builtins = new Set([...builtinModules, 'sqlite']);

const SOURCE_FILE_PATTERN = /\.[cm]?[jt]sx?$/;
const DECLARATION_FILE_PATTERN = /\.d\.(?:cts|mts|ts)$/;
const TEST_FILE_PATTERN = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$/;
const EDGE_FILE_PATTERN = /^(.+)\.edge\.tsx?$/;
const BASE_EXTENSIONS = ['.ts', '.tsx'] as const;
const EDGE_EXTENSIONS = ['.edge.ts', '.edge.tsx'] as const;
const NODE_ONLY_ROOTS = ['src/bin/', 'src/testing/'] as const;
const DEPRECATED_SYNC_SHIM = 'sync.ts';
const TESTS_SEGMENT = 'tests';
const DEFAULT_EXPORT = 'default';

/**
 * Named Node-only modules, keyed by package and listed as path prefixes from
 * the package root. A trailing slash covers a whole folder. Follows the
 * LEGITIMATE_PROCESS_GLOBAL_BOUNDARIES precedent: exceptions are named here,
 * reviewed with the rule, and never configured per package.
 */
const NODE_ONLY_MODULES = new Map<string, readonly string[]>([
  ['@agimon-ai/po-db-postgres', ['src/services/postgresAdapter/index.ts']],
  // Electron main-process adapters, not shared launch configuration or child process orchestration.
  [
    'po-desktop-app',
    [
      'src/adapters/macos/',
      'src/adapters/cloudAccount.ts',
      'src/adapters/electronBridge.ts',
      'src/adapters/mainWindow.ts',
      'src/adapters/pageCapture.ts',
      'src/adapters/quickChat.ts',
      'src/adapters/tray.ts',
    ],
  ],
  [
    '@agimon-ai/po-core',
    [
      'src/server/headlessServer.ts',
      // headlessServer's directory and home helpers, split out unchanged.
      'src/server/headlessServerHttp.ts',
      // The CLI's machine API (packages/cli/po-cli extensions/server.ts); builds Pi's ModelRuntime.
      'src/server/machineApi.ts',
      // Shared machine API and gateway host provider construction, extracted from machineApi.
      'src/server/providerRuntime.ts',
      'src/services/chatgptLogin/',
      'src/services/nodeModelDependencies/',
      'src/exports/history.ts',
      'src/exports/modelGateway.ts',
    ],
  ],
  [
    '@agimon-ai/po-pi-extension',
    ['src/services/piExtensionHost/', 'src/services/piSessionEntries/', 'src/exports/index.ts', 'src/extensions/'],
  ],
  [
    '@agimon-ai/po-provider',
    [
      // Exported only from ./piRuntime and ./codex, which the edge build bans.
      'src/services/sharedModelProviders/',
      'src/services/codexOAuth/',
      'src/exports/codex.ts',
    ],
  ],
  [
    '@agimon-ai/po-session',
    [
      'src/services/durableRequestReceipts/',
      'src/services/sessionWorkspaceMove/',
      'src/services/sqliteSessionHistory/',
    ],
  ],
  [
    '@agimon-ai/po-session-mcp',
    [
      // Session-MCP host: sync store interfaces behind sync hub reservations, POSIX modes, realpath
      // canonicalisation, node:sqlite. Reached only from the CLI's headless server and remote gateway.
      'src/services/sessionMcpRegistrationStore/',
      'src/services/sessionMcpConversations/',
      'src/services/sessionMcpActivity/',
      'src/services/sessionMcpRoutes/',
      // Node composition of the stores above, with a temporary state directory when none is given.
      'src/services/sessionMcpServer/',
    ],
  ],
  [
    '@agimon-ai/po-web-security',
    [
      // On-disk signing key, exported only from ./node, which the Worker never imports.
      'src/services/bundleSigner/',
    ],
  ],
  [
    '@agimon-ai/po-skill',
    [
      // Loads skills from disk with Pi's loader; the Worker build (edgeBuild.test.ts Worker gate) never reaches it.
      'src/services/skillCatalog/',
    ],
  ],
  [
    '@agimon-ai/po-builtin-tools',
    [
      // Pi's local file tools for MCP sessions; the Worker build (edgeBuild.test.ts Worker gate) never reaches it.
      'src/extensions/workspaces/sessions/(backend)/_lib/mcpFileTools.ts',
    ],
  ],
  [
    '@agimon-ai/po-db',
    [
      // Test helper on a Node sqlite connection, published only as ./testing; the edge build never reaches it.
      'src/services/testPoDb/',
    ],
  ],
]);

export function readSource(filePath: string): ts.SourceFile | null {
  if (!fs.existsSync(filePath)) return null;
  return ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
}

export function isHostCapabilityModule(specifier: string): boolean {
  const prefixed = specifier.startsWith(NODE_SCHEME);
  const name = (prefixed ? specifier.slice(NODE_SCHEME.length) : specifier).split('/')[0] ?? '';
  return HOST_CAPABILITY_MODULES.has(name) || (prefixed && PREFIX_ONLY_HOST_CAPABILITY_MODULES.has(name));
}

export function isNodeOnlyPackage(specifier: string): boolean {
  return [...NODE_ONLY_PACKAGES, ...PLATFORM_PACKAGES].some(
    (name) => specifier === name || specifier.startsWith(`${name}/`),
  );
}

export function isTypeOnlyModuleReference(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) {
    return (
      node.isTypeOnly ||
      (node.exportClause !== undefined &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((element) => element.isTypeOnly))
    );
  }
  const clause = node.importClause;
  return (
    clause?.isTypeOnly === true ||
    (clause?.namedBindings !== undefined &&
      clause.name === undefined &&
      ts.isNamedImports(clause.namedBindings) &&
      clause.namedBindings.elements.length > 0 &&
      clause.namedBindings.elements.every((element) => element.isTypeOnly))
  );
}

/** Specifiers this module loads at runtime: value imports, re-exports, import(), and require(). */
export function runtimeModuleSpecifiers(sourceFile: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      !isTypeOnlyModuleReference(node)
    )
      specifiers.push(node.moduleSpecifier.text);
    if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    )
      specifiers.push(node.moduleReference.expression.text);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require') ||
        (ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'module' &&
          node.expression.name.text === 'require')) &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]!)
    )
      specifiers.push(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

const HOST_GLOBALS = new Set([
  'process',
  'Buffer',
  '__dirname',
  '__filename',
  'global',
  'setImmediate',
  'clearImmediate',
]);

function isGlobalThis(node: ts.Expression): boolean {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
    node = node.expression;
  return ts.isIdentifier(node) && node.text === 'globalThis';
}

export function ambientGlobals(source: ts.SourceFile): string[] {
  const found = new Set<string>();
  // Bind just this file, lazily. A parameter, import or local named process is not the host process.
  let checker: ts.TypeChecker | undefined;
  function isLocal(identifier: ts.Identifier): boolean {
    if (!checker) {
      const options = { noLib: true, noResolve: true, types: [], allowJs: true };
      const host = ts.createCompilerHost(options);
      host.getSourceFile = (name) => (name === source.fileName ? source : undefined);
      checker = ts.createProgram([source.fileName], options, host).getTypeChecker();
    }
    return !!checker.resolveName(identifier.text, identifier, ts.SymbolFlags.Value | ts.SymbolFlags.Alias, false);
  }
  function visit(node: ts.Node): void {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isInterfaceDeclaration(node)) return;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isGlobalThis(node.initializer)
    ) {
      for (const item of node.name.elements) {
        const key = item.propertyName ?? item.name;
        if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && HOST_GLOBALS.has(key.text)) found.add(key.text);
      }
    }
    if (ts.isIdentifier(node) && HOST_GLOBALS.has(node.text)) {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
        if (isGlobalThis(parent.expression)) found.add(node.text);
      } else if (
        !('name' in parent && parent.name === node && !ts.isShorthandPropertyAssignment(parent)) &&
        !(ts.isBindingElement(parent) && parent.propertyName === node) &&
        !isLocal(node)
      )
        found.add(
          node.text === 'process' && ts.isPropertyAccessExpression(parent) ? 'process.' + parent.name.text : node.text,
        );
    }
    if (
      ts.isElementAccessExpression(node) &&
      isGlobalThis(node.expression) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      HOST_GLOBALS.has(node.argumentExpression.text)
    )
      found.add(node.argumentExpression.text);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...found].sort();
}

function stripSourceExtension(filePath: string): string {
  return filePath.replace(/\.tsx?$/, '');
}

export function hasEdgeSibling(filePath: string): boolean {
  if (EDGE_FILE_PATTERN.test(filePath)) return false;
  const stem = stripSourceExtension(filePath);
  return EDGE_EXTENSIONS.some((extension) => fs.existsSync(`${stem}${extension}`));
}

function baseSibling(edgeFilePath: string): string | undefined {
  const stem = path.join(path.dirname(edgeFilePath), path.basename(edgeFilePath).replace(EDGE_FILE_PATTERN, '$1'));
  return BASE_EXTENSIONS.map((extension) => `${stem}${extension}`).find((candidate) => fs.existsSync(candidate));
}

/** Resolve package-local runtime edges, preferring edge replacements over their base. */
export function isReachableFromEdge(filePath: string, configRoot: string): boolean {
  const pending = fs
    .globSync(['*.edge.ts', '*.edge.tsx', 'src/**/*.edge.ts', 'src/**/*.edge.tsx'], { cwd: configRoot })
    .map((name) => path.resolve(configRoot, name));
  const seen = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (current === path.resolve(filePath)) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    const source = readSource(current);
    if (!source) continue;
    for (const specifier of runtimeModuleSpecifiers(source)) {
      if (!specifier.startsWith('.')) continue;
      const target = path.resolve(path.dirname(current), specifier.replace(/\.[jt]sx?$/, ''));
      const next = [target, path.join(target, 'index')]
        .flatMap((stem) => [...EDGE_EXTENSIONS, ...BASE_EXTENSIONS].map((ext) => stem + ext))
        .find((candidate) => fs.existsSync(candidate));
      if (next) pending.push(next);
    }
  }
  return false;
}

export function isNodeVariant(filePath: string, configRoot: string): boolean {
  return (
    hasEdgeSibling(filePath) ||
    (path.basename(filePath) === DEPRECATED_SYNC_SHIM && !isReachableFromEdge(filePath, configRoot))
  );
}

export function runtimeLocation(filePath: string, configRoot: string) {
  const project = projectPath(filePath, configRoot);
  if (
    !project ||
    !SOURCE_FILE_PATTERN.test(project) ||
    DECLARATION_FILE_PATTERN.test(project) ||
    TEST_FILE_PATTERN.test(project)
  )
    return null;
  const prefix =
    project.match(/^(?:(?:packages|layers)\/[^/]+\/[^/]+\/|internal\/apps\/(?:[^/]+\/)+?(?=src\/))/u)?.[0] ?? '';
  const relative = project.slice(prefix.length);
  if (!relative.startsWith('src/') && (!/^[^/]+\.tsx?$/u.test(relative) || /\.config\.tsx?$/u.test(relative)))
    return null;
  if (
    relative.split('/').includes(TESTS_SEGMENT) ||
    NODE_ONLY_ROOTS.some((root) => relative.startsWith(root)) ||
    /^(?:src\/cli\/|(?:src\/)?cli\.ts$)/u.test(relative)
  )
    return null;
  const root = path.resolve(configRoot, prefix);
  const name = readPackageManifest(root)?.name ?? '';
  if (
    /^@agimon-ai\/(?:po-host-|po-build$|po-cloudflare-kit$|vibe-lint-plugin-)/u.test(name) ||
    (name === '@agimon-ai/po-cloudflare' && relative === 'edgeBuild.ts')
  )
    return null;
  const key = name + '/' + relative;
  const coreKey = root.split(path.sep).join('/').includes('/packages/core/')
    ? path.basename(root) + '/' + relative
    : undefined;
  const edge = EDGE_FILE_PATTERN.test(relative);
  const portable =
    edge || (name === '@agimon-ai/po-cloudflare' && /^(?:src\/composition\/|worker[^/]+\.ts$)/u.test(relative));
  const named =
    !edge &&
    path.basename(relative) !== DEPRECATED_SYNC_SHIM &&
    NODE_ONLY_MODULES.get(name)?.some((entry) =>
      entry.endsWith('/') ? relative.startsWith(entry) : relative === entry,
    );
  return { root, relative, key, coreKey, portable, named };
}

export function inventory(source: ts.SourceFile, location: NonNullable<ReturnType<typeof runtimeLocation>>) {
  const { key, coreKey, portable, named } = location;
  const specifiers = [...new Set(runtimeModuleSpecifiers(source))].sort();
  const banned = specifiers.filter(
    (name) =>
      (name.startsWith(NODE_SCHEME) || builtins.has(name)) &&
      !(portable && PORTABLE_NODE.has(name.replace(/^node:/u, ''))),
  );
  const syncShims = named
    ? []
    : specifiers.filter((specifier) => {
        if (!/^\.{1,2}\/(?:.*\/)?sync(?:\.[jt]s)?$/.test(specifier)) return false;
        const shim = path.resolve(path.dirname(source.fileName), specifier.replace(/\.[jt]s$/, '') + '.ts');
        return fs.existsSync(shim) && !hasEdgeSibling(shim);
      });
  return {
    key,
    coreKey,
    builtins: banned,
    globals: ambientGlobals(source),
    nodePackages: named ? [] : specifiers.filter(isNodeOnlyPackage),
    syncShims,
  };
}

/** Unfiltered by migration baselines, so CI can check each shrink-only list independently. */
export function nodeDiInventory(filePath: string, configRoot: string) {
  const location = runtimeLocation(filePath, configRoot);
  if (!location || isNodeVariant(filePath, location.root)) return null;
  const source = readSource(filePath);
  return source && inventory(source, location);
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) === true;
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name)));
}

/**
 * The export surface a caller can import: every named value and type export,
 * `default`, and each unresolved `export *` by its specifier.
 */
export function exportedNames(sourceFile: ts.SourceFile, valuesOnly = false): Set<string> {
  const names = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (valuesOnly && statement.isTypeOnly) continue;
      if (!statement.exportClause) {
        if (statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier))
          names.add(`* from '${statement.moduleSpecifier.text}'`);
      } else if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements)
          if (!valuesOnly || !element.isTypeOnly) names.add(element.name.text);
      } else {
        names.add(statement.exportClause.name.text);
      }
      continue;
    }
    if (ts.isExportAssignment(statement)) {
      names.add(DEFAULT_EXPORT);
      continue;
    }
    if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) continue;
    if (valuesOnly && (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement))) continue;
    if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) {
      names.add(DEFAULT_EXPORT);
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        for (const name of bindingNames(declaration.name)) names.add(name);
      }
      continue;
    }
    if (
      (ts.isClassDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isFunctionDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isModuleDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)) &&
      statement.name &&
      ts.isIdentifier(statement.name)
    )
      names.add(statement.name.text);
  }
  return names;
}

function edgeSurfaceProblem(edgeFilePath: string, edgeSource: ts.SourceFile): string | null {
  const base = baseSibling(edgeFilePath);
  const edgeName = path.basename(edgeFilePath);
  if (!base)
    return `${edgeName} has no base sibling. Add ${edgeName.replace(EDGE_FILE_PATTERN, '$1')}.ts beside it, the module the Node build resolves.`;
  const baseSource = readSource(base);
  if (!baseSource) return null;
  const edgeNames = exportedNames(edgeSource);
  const baseNames = exportedNames(baseSource);
  const missing = [...baseNames].filter((name) => !edgeNames.has(name)).sort();
  const extra = [...edgeNames].filter((name) => !baseNames.has(name)).sort();
  const edgeValues = exportedNames(edgeSource, true);
  const baseValues = exportedNames(baseSource, true);
  const changed = [...baseNames]
    .filter((name) => edgeNames.has(name) && baseValues.has(name) !== edgeValues.has(name))
    .sort();
  if (missing.length === 0 && extra.length === 0 && changed.length === 0) return null;
  const parts = [
    changed.length > 0 ? `value/type mismatch ${changed.join(', ')}` : '',
    missing.length > 0 ? `missing ${missing.join(', ')}` : '',
    extra.length > 0 ? `extra ${extra.join(', ')}` : '',
  ].filter(Boolean);
  return `${edgeName} must export the same names as ${path.basename(base)}: ${parts.join('; ')}.`;
}

/** Verify a single .edge.ts/.edge.tsx file matches its base sibling value and type exports. */
export function checkEdgeExportParity(edgeFilePath: string): string | null {
  const edgeSource = readSource(edgeFilePath);
  if (!edgeSource) return `Unable to read ${edgeFilePath}.`;
  return edgeSurfaceProblem(edgeFilePath, edgeSource);
}

export const poEdgePortable: RuleDefinition = {
  preflight: true,
  rule: 'Source stays portable to edge runtimes: Node builtins, host globals and platform dependencies are used only by a module with an .edge sibling or a named Node-only module, and every .edge module mirrors its base export surface',
  rationale:
    'The same package builds for Node and for edge runtimes such as Cloudflare Workers, where node:fs, node:child_process, sockets, sqlite, and the module loader do not exist. Host capabilities go through Effect platform contracts (po/fs, po/shell, po/sqlite), an injected PoPlatform, or a named Node-only module. Where a file must differ by runtime, X.edge.ts replaces X.ts in the edge build, so it has to export exactly what X.ts exports or edge callers break at bundle time.',
  check(filePath, configRoot) {
    const location = runtimeLocation(filePath, configRoot);
    if (!location) return null;
    const { relative: relativePath } = location;
    const sourceFile = readSource(filePath);
    if (!sourceFile) return null;
    const problems: string[] = [];
    if (!isNodeVariant(filePath, location.root)) {
      const { globals, builtins: banned, syncShims, nodePackages } = inventory(sourceFile, location);
      if (globals.length)
        problems.push('Ambient host globals: ' + globals.join(', ') + '. Use ' + formatBuiltinGuidance(globals) + '.');
      if (!location.named && banned.length)
        problems.push(
          `Value import of Node builtin ${banned.join(', ')}. Use ${formatBuiltinGuidance(banned)}, or add ${path.basename(stripSourceExtension(relativePath))}.edge.ts beside this file. Type-only imports are fine.`,
        );
      for (const specifier of syncShims)
        problems.push('Node-only shim ' + specifier + ' must stay behind a host binding.');
      if (nodePackages.length)
        problems.push(
          `Value import of Node-only package ${nodePackages.join(', ')}, which requires a platform binding. Add ${path.basename(stripSourceExtension(relativePath))}.edge.ts beside this file, take the capability from an injected service, or name the module in NODE_ONLY_MODULES. Type-only imports are fine.`,
        );
    }
    if (EDGE_FILE_PATTERN.test(path.basename(relativePath))) {
      const surface = edgeSurfaceProblem(filePath, sourceFile);
      if (surface) problems.push(surface);
    } else {
      const stem = stripSourceExtension(filePath);
      const edgeTwin = EDGE_EXTENSIONS.map((extension) => `${stem}${extension}`).find((candidate) =>
        fs.existsSync(candidate),
      );
      const edgeSource = edgeTwin ? readSource(edgeTwin) : null;
      if (edgeTwin && edgeSource) {
        const surface = edgeSurfaceProblem(edgeTwin, edgeSource);
        if (surface) problems.push(surface);
      }
    }
    return problems.length > 0 ? problems.join(' ') : null;
  },
};
