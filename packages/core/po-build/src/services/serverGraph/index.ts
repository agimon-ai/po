// sync: Atomic temp+rename matches contentProvenance; AST parsing loads rolldown/parseAst from tsdown asynchronously.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { ExtensionEntry, ExtensionGraph, ExtensionScope } from '../../types/extensionGraph';
import { toSnake } from '../identity';
import type { BuildServerGraphOptions, ServerGraphMetadata, ServerGraphModule, ServerGraphScope } from './type';

export const SERVER_GRAPH_ARTIFACT = 'dist/po-server-graph.json';
export const SERVER_GRAPH_FILE = 'po-server-graph.json';

const SCOPES: readonly ExtensionScope[] = ['host', 'workspace', 'session'];
const ESM_EXTENSIONS = ['.mjs', '.js'];
const PLUGIN_ABI_SOURCE = '@agimon-ai/po-core/pluginAbi';

type AstNode = Record<string, unknown> & { readonly type: string };
type ParseAstFn = (source: string, options?: { readonly lang?: string }) => { readonly body?: readonly unknown[] };

const parserCache = new Map<string, Promise<ParseAstFn>>();

async function loadParseAst(packageDir: string): Promise<ParseAstFn> {
  const key = path.resolve(packageDir);
  const existing = parserCache.get(key);
  if (existing !== undefined) return existing;
  const loader = (async () => {
    const fromHere = createRequire(import.meta.url);
    const tsdownPkg = fromHere.resolve('tsdown/package.json', { paths: [key, import.meta.dirname] });
    const fromTsdown = createRequire(tsdownPkg);
    const parseAstPath = fromTsdown.resolve('rolldown/parseAst');
    const mod = (await import(pathToFileURL(parseAstPath).href)) as { parseAst?: ParseAstFn };
    if (typeof mod.parseAst !== 'function') {
      throw new Error(`rolldown/parseAst at ${parseAstPath} did not export parseAst.`);
    }
    return mod.parseAst;
  })();
  parserCache.set(key, loader);
  return loader;
}

function asNode(value: unknown): AstNode | undefined {
  return value !== null && typeof value === 'object' && 'type' in value ? (value as AstNode) : undefined;
}

function unwrapExpression(value: unknown): AstNode | undefined {
  let current = asNode(value);
  while (
    current !== undefined &&
    (current.type === 'ParenthesizedExpression' ||
      current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'TSNonNullExpression')
  ) {
    current = asNode(current.expression);
  }
  return current;
}

function stringLiteral(value: unknown): string | undefined {
  const node = unwrapExpression(value);
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  return undefined;
}

function extractEventFromObject(object: AstNode): string | undefined {
  if (object.type !== 'ObjectExpression' || !Array.isArray(object.properties)) return undefined;
  let found: string | undefined;
  for (const raw of object.properties) {
    const prop = asNode(raw);
    if (!prop || prop.type !== 'Property' || prop.computed) continue;
    if (prop.kind !== undefined && prop.kind !== 'init') continue;
    const key = asNode(prop.key);
    const name = key?.type === 'Identifier' ? key.name : key?.type === 'Literal' ? key.value : undefined;
    if (name !== 'event') continue;
    // Later literal properties override earlier spreads/keys in JS object evaluation.
    found = stringLiteral(prop.value);
  }
  return found;
}

function extractEventFromFunction(fn: AstNode): string | undefined {
  const body = unwrapExpression(fn.body);
  if (!body) return undefined;
  if (body.type === 'ObjectExpression') return extractEventFromObject(body);
  if (body.type !== 'BlockStatement' || !Array.isArray(body.body)) return undefined;
  const events = new Set<string>();
  const visit = (raw: unknown): void => {
    const node = asNode(raw);
    if (!node) return;
    // Do not cross into nested functions; their returns belong to handlers, not the hook declaration.
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      return;
    }
    if (node.type === 'ReturnStatement') {
      const arg = unwrapExpression(node.argument);
      if (arg?.type === 'ObjectExpression') {
        const event = extractEventFromObject(arg);
        if (event !== undefined) events.add(event);
      }
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
      } else if (value !== null && typeof value === 'object' && 'type' in value) {
        visit(value);
      }
    }
  };
  for (const stmt of body.body) visit(stmt);
  return events.size === 1 ? [...events][0] : undefined;
}

function extractEventFromHookArg(arg: unknown): string | undefined {
  const node = unwrapExpression(arg);
  if (!node) return undefined;
  if (node.type === 'ObjectExpression') return extractEventFromObject(node);
  if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') {
    return extractEventFromFunction(node);
  }
  if (node.type === 'CallExpression' && Array.isArray(node.arguments)) {
    const callee = asNode(node.callee);
    const method = callee?.type === 'MemberExpression' && !callee.computed ? asNode(callee.property)?.name : undefined;
    if (method === 'succeed') return extractEventFromHookArg(node.arguments[0]);
    if (method === 'map' || method === 'flatMap' || method === 'andThen') {
      return extractEventFromHookArg(node.arguments[1] ?? node.arguments[0]);
    }
    if (method === 'gen') return extractEventFromHookArg(node.arguments[0]);
  }
  return undefined;
}

/**
 * Reads an explicit literal `event` property from a routed hook file's default `defineHook(...)`
 * export (including `Effect.succeed`, `Effect.map`, `Effect.flatMap`, and `Effect.gen` wrappers).
 */
export async function extractHookEventOverride(
  filePath: string,
  packageDir: string = path.dirname(filePath),
): Promise<string | undefined> {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return undefined;
  const parseAst = await loadParseAst(packageDir);
  const source = fs.readFileSync(filePath, 'utf8');
  const lang = filePath.endsWith('.tsx')
    ? 'tsx'
    : filePath.endsWith('.ts') || filePath.endsWith('.mts') || filePath.endsWith('.cts')
      ? 'ts'
      : 'js';
  const ast = parseAst(source, { lang });
  const body = ast.body;
  if (!Array.isArray(body)) return undefined;

  const localNames = new Set<string>();
  const containers = new Set<string>();
  for (const raw of body) {
    const item = asNode(raw);
    if (
      item?.type !== 'ImportDeclaration' ||
      item.importKind === 'type' ||
      stringLiteral(item.source) !== PLUGIN_ABI_SOURCE ||
      !Array.isArray(item.specifiers)
    ) {
      continue;
    }
    for (const rawSpec of item.specifiers) {
      const spec = asNode(rawSpec);
      if (spec?.type !== 'ImportSpecifier' || spec.importKind === 'type') continue;
      const imported = asNode(spec.imported);
      const local = asNode(spec.local);
      if (imported?.name === 'defineRoutedContribution' && typeof local?.name === 'string') containers.add(local.name);
      if (imported?.name === 'defineHook' && typeof local?.name === 'string') {
        localNames.add(local.name);
      }
    }
  }
  if (localNames.size === 0) return undefined;

  const defaultExport = body.map(asNode).find((item) => item?.type === 'ExportDefaultDeclaration');
  let call = unwrapExpression(defaultExport?.declaration);
  const container = asNode(call?.callee);
  if (
    call?.type === 'CallExpression' &&
    Array.isArray(call.arguments) &&
    typeof container?.name === 'string' &&
    containers.has(container.name)
  )
    call = unwrapExpression(call.arguments[0]);
  if (call?.type !== 'CallExpression' || !Array.isArray(call.arguments)) return undefined;
  const callee = asNode(call.callee);
  if (callee?.type !== 'Identifier' || typeof callee.name !== 'string' || !localNames.has(callee.name)) {
    return undefined;
  }
  return extractEventFromHookArg(call.arguments[0]);
}

/**
 * Extracts static ESM import and re-export specifiers using Rolldown's AST parser.
 * Only top-level `ImportDeclaration`, `ExportNamedDeclaration`, and `ExportAllDeclaration`
 * nodes with string literal sources are returned.
 */
export async function extractStaticImports(source: string, packageDir: string = process.cwd()): Promise<string[]> {
  const parseAst = await loadParseAst(packageDir);
  const ast = parseAst(source, { lang: 'js' });
  const body = ast.body;
  if (!Array.isArray(body)) return [];

  const specifiers = new Set<string>();
  for (const raw of body) {
    const node = asNode(raw);
    if (!node) continue;
    if (
      (node.type === 'ImportDeclaration' && node.importKind !== 'type') ||
      (node.type === 'ExportNamedDeclaration' && node.exportKind !== 'type') ||
      (node.type === 'ExportAllDeclaration' && node.exportKind !== 'type')
    ) {
      const specifier = stringLiteral(node.source);
      if (specifier !== undefined) specifiers.add(specifier);
    }
  }
  return [...specifiers].sort();
}

function uniqueSorted(values: readonly string[] | undefined): string[] {
  return [...new Set(values ?? [])].sort();
}

function normalizeRelative(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

function resolveLocalEsm(packageDir: string, fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined;
  const clean = specifier.split(/[?#]/u, 1)[0] ?? '';
  if (!clean) return undefined;
  const resolved = path.resolve(path.dirname(fromFile), clean);
  const relative = path.relative(packageDir, resolved).split(path.sep).join('/');
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  if (!ESM_EXTENSIONS.some((ext) => relative.endsWith(ext))) return undefined;
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return undefined;
  return relative;
}

async function hookEventsByScope(packageDir: string, graph: ExtensionGraph): Promise<Map<ExtensionScope, string[]>> {
  const byScope = new Map<ExtensionScope, string[]>();
  const hooks: ExtensionEntry[] = graph.entries.filter(
    (entry) => entry.side === 'backend' && entry.platform === 'server' && entry.surface === 'hook',
  );
  for (const entry of hooks) {
    const override = await extractHookEventOverride(path.join(packageDir, entry.file), packageDir);
    const list = byScope.get(entry.scope) ?? [];
    list.push(override ?? toSnake(entry.name));
    byScope.set(entry.scope, list);
  }
  return byScope;
}

export async function buildServerGraph(options: BuildServerGraphOptions): Promise<ServerGraphMetadata | undefined> {
  const packageDir = path.resolve(options.packageDir);
  const entry = normalizeRelative(options.entry);
  const entryPath = path.join(packageDir, entry);
  if (!fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) return undefined;

  const discovered = new Map<string, ServerGraphModule>();
  const queue: string[] = [entry];

  while (queue.length > 0) {
    const relative = queue.shift()!;
    if (discovered.has(relative)) continue;
    const absolute = path.join(packageDir, relative);
    const bytes = fs.readFileSync(absolute);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const imports = await extractStaticImports(bytes.toString('utf8'), packageDir);
    discovered.set(relative, { sha256, imports });
    for (const specifier of imports) {
      const next = resolveLocalEsm(packageDir, absolute, specifier);
      if (next !== undefined && !discovered.has(next)) queue.push(next);
    }
  }

  const modules: Record<string, ServerGraphModule> = {};
  for (const key of [...discovered.keys()].sort()) {
    modules[key] = discovered.get(key)!;
  }

  const hooksByScope = await hookEventsByScope(packageDir, options.graph);
  const scopes: Partial<Record<ExtensionScope, ServerGraphScope>> = {};
  for (const scope of SCOPES) {
    const provides = uniqueSorted(options.serverContracts.provides?.[scope]);
    const injects = uniqueSorted(options.serverContracts.injects?.[scope]);
    const follows: string[] = [];
    const hooks = uniqueSorted(hooksByScope.get(scope));
    if (provides.length > 0 || injects.length > 0 || follows.length > 0 || hooks.length > 0) {
      scopes[scope] = { provides, injects, follows, hooks };
    }
  }

  return {
    version: 1,
    packageName: options.packageName,
    entry,
    modules,
    scopes,
    ...(options.serverContracts.migrationData && { migrationData: options.serverContracts.migrationData }),
  };
}

export function removeServerGraph(packageDir: string): void {
  fs.rmSync(path.join(path.resolve(packageDir), SERVER_GRAPH_ARTIFACT), { force: true });
}

export async function writeServerGraph(options: BuildServerGraphOptions): Promise<void> {
  const packageDir = path.resolve(options.packageDir);
  const metadata = await buildServerGraph(options);
  if (metadata === undefined) {
    removeServerGraph(packageDir);
    return;
  }
  const target = path.join(packageDir, SERVER_GRAPH_ARTIFACT);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(metadata) + '\n');
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
