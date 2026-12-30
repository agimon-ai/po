import type { Alias, Plugin } from 'vite';

import { cliHost, path, pathDelimiter, pathToFileURL } from '../../bin/hostBootstrap';
import { rootCompositions } from '../cli/sessionComposition';
import { compositionPackageRoots } from './index';
import { devPluginRoots, PLUGIN_ROOTS_ENV } from './webDevRoots';
import type { WebPluginRegistryModules } from './webPluginGenerate';

const PO_ROOT_ENV = 'PO_ROOT';

/**
 * The modules the cockpit supplies page-wide, rather than each plugin
 * carrying its own copy.
 *
 * Build-time metadata, and it stays here rather than in a browser-facing
 * barrel on purpose: exporting it from po-core/web put the literal list
 * into the shipped cockpit bundle, where a plugin's own specifier strings
 * would then appear as data.
 */
export const WEB_PLUGIN_RUNTIME_SPECIFIERS = [
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  '@tanstack/store',
  '@tanstack/react-store',
  '@tanstack/react-router',
  '@agimon-ai/po-web-dashboard',
  '@agimon-ai/po-web-dashboard/views',
  '@agimon-ai/po-core/web',
  '@agimon-ai/po-web-components',
  '@agimon-ai/po-web-security/browser',
  '@codemirror/state',
  '@codemirror/view',
] as const;

const WEB_PLUGIN_RUNTIME_PROPERTIES: Record<(typeof WEB_PLUGIN_RUNTIME_SPECIFIERS)[number], string> = {
  react: 'react',
  'react/jsx-runtime': 'reactJsxRuntime',
  'react/jsx-dev-runtime': 'reactJsxDevRuntime',
  'react-dom': 'reactDom',
  'react-dom/client': 'reactDomClient',
  '@tanstack/store': 'tanstackStore',
  '@tanstack/react-store': 'tanstackReactStore',
  '@tanstack/react-router': 'tanstackRouter',
  '@agimon-ai/po-web-dashboard': 'dashboard',
  '@agimon-ai/po-web-dashboard/views': 'dashboardViews',
  '@agimon-ai/po-core/web': 'webContracts',
  '@agimon-ai/po-web-components': 'webComponents',
  '@agimon-ai/po-web-security/browser': 'webSecurityBrowser',
  '@codemirror/state': 'codemirrorState',
  '@codemirror/view': 'codemirrorView',
};

type WebPluginRuntimeSpecifier = (typeof WEB_PLUGIN_RUNTIME_SPECIFIERS)[number];

/** Expression for a shared module supplied by the session shell. */
export function webPluginRuntimeGlobal(specifier: WebPluginRuntimeSpecifier): string {
  return `globalThis.PoWebPluginRuntime.${WEB_PLUGIN_RUNTIME_PROPERTIES[specifier]}`;
}

/** The React family ships CommonJS, so its names come from loading it rather than parsing it. */
const COMMONJS_RUNTIME_SPECIFIERS: ReadonlySet<string> = new Set([
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
]);

const FACADE_PREFIX = '\0po-web-runtime:';
/** The chunk every facade lands in, so each shared module is read from the runtime once. */
export const WEB_PLUGIN_FACADE_CHUNK = 'po-web-runtime';

/** True for a module id that is one of the shared-module facades. */
export function isWebPluginFacade(id: string): boolean {
  return id.startsWith(FACADE_PREFIX);
}

/** The ES module name of a default export. */
const DEFAULT_EXPORT = 'default';

type AstNode = { type: string; [key: string]: unknown };

function patternNames(pattern: AstNode): string[] {
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name as string];
    case 'ObjectPattern':
      return (pattern.properties as AstNode[]).flatMap((property) =>
        patternNames((property.type === 'RestElement' ? property.argument : property.value) as AstNode),
      );
    case 'ArrayPattern':
      return (pattern.elements as (AstNode | null)[]).flatMap((element) => (element ? patternNames(element) : []));
    case 'RestElement':
      return patternNames(pattern.argument as AstNode);
    case 'AssignmentPattern':
      return patternNames(pattern.left as AstNode);
    default:
      return [];
  }
}

function exportedName(node: AstNode): string {
  return node.type === 'Identifier' ? (node.name as string) : String(node.value);
}

/** Static reading of an ES module's export names, as the facade plugin needs it. */
export interface ExportNameReader {
  parse: (code: string) => { body: unknown[] };
  /** Resolves a bare specifier from the file that imports it, to a file path. */
  resolve: (source: string, importer: string) => Promise<string | undefined>;
}

/**
 * The export names of an ES module file. `export *` is followed through relative paths,
 * and through a bare specifier only when that specifier is itself a shared module
 * (resolved from the re-exporting file, since that is the copy the runtime object holds).
 * Any other bare `export *` and any unparseable file fail the build.
 */
export async function esModuleExportNames(
  specifier: string,
  file: string,
  reader: ExportNameReader,
  seen: Set<string> = new Set(),
): Promise<Set<string>> {
  const names = new Set<string>();
  if (seen.has(file)) return names;
  seen.add(file);
  let body: AstNode[];
  try {
    body = reader.parse(await cliHost.hostControlFiles.readFile(file, 'utf8')).body as AstNode[];
  } catch (error) {
    throw new Error(
      `The shared module '${specifier}' cannot be parsed at ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const shared: ReadonlySet<string> = new Set(WEB_PLUGIN_RUNTIME_SPECIFIERS);
  for (const node of body) {
    if (node.type === 'ExportDefaultDeclaration') names.add(DEFAULT_EXPORT);
    if (node.type === 'ExportNamedDeclaration') {
      const declaration = node.declaration as AstNode | null;
      if (declaration?.type === 'VariableDeclaration') {
        for (const declarator of declaration.declarations as AstNode[])
          for (const name of patternNames(declarator.id as AstNode)) names.add(name);
      } else if (declaration) {
        names.add((declaration.id as AstNode).name as string);
      }
      for (const entry of (node.specifiers as AstNode[] | undefined) ?? [])
        names.add(exportedName(entry.exported as AstNode));
    }
    if (node.type === 'ExportAllDeclaration') {
      if (node.exported) {
        names.add(exportedName(node.exported as AstNode));
        continue;
      }
      const source = String((node.source as AstNode).value);
      let target: string | undefined;
      if (source.startsWith('./') || source.startsWith('../')) target = path.resolve(path.dirname(file), source);
      else if (shared.has(source)) {
        target = await reader.resolve(source, file);
        if (target === undefined)
          throw new Error(
            `The shared module '${specifier}' re-exports '${source}', which does not resolve from ${file}.`,
          );
      } else
        throw new Error(
          `The shared module '${specifier}' re-exports everything from the bare specifier '${source}' (${file}), which is not a shared module; its names cannot be listed.`,
        );
      for (const name of await esModuleExportNames(specifier, target, reader, seen))
        if (name !== DEFAULT_EXPORT) names.add(name);
    }
  }
  return names;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

/** A module that reads one shared module from the page runtime and re-exports the given names. */
export function renderWebPluginFacade(specifier: WebPluginRuntimeSpecifier, names: Iterable<string>): string {
  const all = new Set(names);
  const lines = [`const runtime = ${webPluginRuntimeGlobal(specifier)};`];
  const exported: string[] = [];
  let index = 0;
  for (const name of [...all].sort()) {
    if (name === DEFAULT_EXPORT) continue;
    const local = `_${String(index++)}`;
    lines.push(`const ${local} = runtime[${JSON.stringify(name)}];`);
    exported.push(`${local} as ${IDENTIFIER.test(name) ? name : JSON.stringify(name)}`);
  }
  if (exported.length > 0) lines.push(`export { ${exported.join(', ')} };`);
  // CommonJS has no default export of its own; interop treats the whole object as one.
  if (all.has(DEFAULT_EXPORT)) lines.push('export default runtime["default"];');
  else if (COMMONJS_RUNTIME_SPECIFIERS.has(specifier)) lines.push('export default runtime;');
  lines.push('');
  return lines.join('\n');
}

/**
 * Resolves every shared runtime specifier to a virtual facade that re-exports, by name,
 * from `globalThis.PoWebPluginRuntime`, so ES-module slot entries can import them without
 * the page providing an import map. Names come from the host's own copy of each module.
 */
export function webPluginRuntimeFacadePlugin(hostRoot: string): Plugin {
  const shared: ReadonlySet<string> = new Set(WEB_PLUGIN_RUNTIME_SPECIFIERS);
  const hostImporter = path.join(hostRoot, 'package.json');
  const hostRequire = cliHost.moduleLoader.createRequire(pathToFileURL(hostImporter));
  return {
    name: 'po-web-runtime-facades',
    enforce: 'pre',
    resolveId(source) {
      return shared.has(source) ? `${FACADE_PREFIX}${source}` : null;
    },
    async load(id) {
      if (!isWebPluginFacade(id)) return null;
      const specifier = id.slice(FACADE_PREFIX.length) as WebPluginRuntimeSpecifier;
      if (COMMONJS_RUNTIME_SPECIFIERS.has(specifier))
        return renderWebPluginFacade(
          specifier,
          hostRequire(specifier, (exports) => Object.keys(exports as object)),
        );
      const resolveFile = async (source: string, importer: string): Promise<string | undefined> => {
        const resolved = await this.resolve(source, importer, { skipSelf: true });
        return resolved ? (resolved.id.split('?')[0] ?? resolved.id) : undefined;
      };
      const file = await resolveFile(specifier, hostImporter);
      if (file === undefined) throw new Error(`The shared module '${specifier}' does not resolve from ${hostRoot}.`);
      const { parseAst } = await import('vite');
      return renderWebPluginFacade(
        specifier,
        await esModuleExportNames(specifier, file, { parse: (code) => parseAst(code), resolve: resolveFile }),
      );
    },
  };
}

/** Resolves generated JSX imports from the host instead of a plugin's optional React peer tree. */
export function webPluginRuntimeAliases(clientRoot: string): Alias[] {
  const runtimeParent = pathToFileURL(path.join(clientRoot, 'index.html'));
  return WEB_PLUGIN_RUNTIME_SPECIFIERS.filter((specifier) => specifier.startsWith('react/jsx-')).map((specifier) => ({
    find: new RegExp(`^${specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'u'),
    replacement: cliHost.moduleLoader.resolve(specifier, runtimeParent),
  }));
}

/**
 * Swaps the committed builtin registry modules for generated ones. A
 * resolveId hook rather than resolve.alias because aliases match raw import
 * specifiers while these two are known by their resolved paths. Both the
 * sync-time build and the dev server use it, so a plugin edit in dev is the
 * same module the bundle would carry.
 */
export function webPluginOverridePlugin(clientRoot: string, generated: WebPluginRegistryModules): Plugin {
  const overrides = new Map([
    [path.join(clientRoot, 'app', 'webPlugins.generated.ts'), generated.clientModulePath],
    [path.join(clientRoot, 'styles', 'webPluginSources.generated.css'), generated.cssModulePath],
  ]);
  return {
    name: 'po-web-plugin-overrides',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!source.includes('webPlugins.generated') && !source.includes('webPluginSources.generated.css')) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      return overrides.get(resolved.id) ?? null;
    },
  };
}

/**
 * The CSS sources module cannot ride the resolveId hook: Vite and Tailwind
 * resolve CSS @import through Vite's own id resolver, which consults aliases
 * but no plugin hooks. Without this the builtin (empty) @source list ships
 * and every plugin-only utility class is missing.
 */
export function webPluginCssAlias(generated: WebPluginRegistryModules): Alias {
  return { find: /^\.\/webPluginSources\.generated\.css$/, replacement: generated.cssModulePath };
}

/** The plugin package roots the dev server should serve, from an explicit override or PO_ROOT. */
export async function readDevPluginRoots(
  environment: Record<string, string | undefined>,
  homeDirectory: string,
): Promise<string[]> {
  const explicit = environment[PLUGIN_ROOTS_ENV];
  if (explicit !== undefined && explicit !== '') {
    return devPluginRoots({ envValue: explicit, rootsFileText: undefined, delimiter: pathDelimiter });
  }
  const repoRoot = environment[PO_ROOT_ENV];
  if (repoRoot === undefined || repoRoot === '') return [];
  // Resolved live from the root's configuration and installed packages, as the server does.
  return compositionPackageRoots(await rootCompositions({ root: repoRoot, homeDirectory, environment }));
}
