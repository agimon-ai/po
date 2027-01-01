// Build-time pieces of the private Cloudflare Worker build. Node-side only: tsdown.config.ts
// and tests import this; Worker code never does.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { poHostPlugin } from '@agimon-ai/po-build/rolldown';
import { extensionSourceEntries } from '@agimon-ai/po-build/tsdown';
import { normalizeFederationOperations } from '@agimon-ai/po-core';
import { canonicalContractJson, pluginCatalogSchema } from '@agimon-ai/po-core/apiContracts';
import { aggregateLocale, type LocaleCatalog } from '@agimon-ai/po-core/locale';
import {
  packageContentRevision,
  packageSourceFiles,
  packageContentFiles,
  type RuntimePackageContent,
} from '@agimon-ai/po-core/platform';
import { declaredServerPackagesOf } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { validCapabilityOperations } from '@agimon-ai/po-mesh';
import { Schema } from 'effect';
import type { Rolldown } from 'tsdown';

import { COMPOSED_PACKAGES, WEB_ONLY_PACKAGES } from './src/composition/composedPackages.ts';
type Plugin = Rolldown.Plugin;

// Keep imports statically analyzable while escaping every non-path character in JS source.
export function importLiteral(path: string) {
  return '"' + path.replace(/[^a-zA-Z0-9_@./:-]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '"';
}

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

/** `.edge` variants win over their base sibling, for files and `dir/index` alike. */
export const EDGE_EXTENSIONS = ['.edge.ts', '.edge.tsx', '.ts', '.tsx', '.mjs', '.js', '.json'];
/** Same condition order wrangler uses for Workers. */
export const EDGE_CONDITIONS = ['workerd', 'worker', 'browser', 'import', 'default'];

/** Reviewed workerd nodejs_compat imports. Unknown builtins fail closed. */
export const PORTABLE_NODE = new Set([
  'async_hooks',
  'buffer',
  'crypto',
  'dns/promises', // Better Auth SSO domain verification
  'events',
  'path',
  'stream',
  'string_decoder',
  'timers',
  'url',
  'util',
  'zlib',
]);
export const BANNED_PACKAGES = [
  '@earendil-works/pi-coding-agent',
  '@agimon-ai/po-host-node',
  '@agimon-ai/po-pi-extension',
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
];
// Lint also guards direct platform dependencies, even when the bundler leaves them external.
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

export const VIRTUAL_WORKER_ALIASES = {
  // Durable Object providers are fixed deployment wiring, not selected extension contributions.
  'virtual:po-worker-crypto': path.join(import.meta.dirname, 'workerCrypto.ts'),
  'virtual:po-worker-async-context': path.join(import.meta.dirname, 'workerAsyncContext.ts'),
  'virtual:po-worker-sha256': path.join(import.meta.dirname, 'workerSha256.ts'),
  'virtual:po-worker-buffer': path.join(import.meta.dirname, 'workerBuffer.ts'),
  'virtual:po-worker-path': path.join(import.meta.dirname, 'workerPath.ts'),
  'virtual:po-worker-bindings': path.join(import.meta.dirname, 'workerBindings.ts'),
  'virtual:po-worker-identity': path.join(import.meta.dirname, 'workerIdentity.ts'),
  'virtual:po-worker-spreadsheet': path.join(import.meta.dirname, 'workerSpreadsheet.ts'),
};

const BUILTINS = new Set(builtinModules);

/**
 * Banned imports from third-party code that cannot run on workerd, each with the reason. They stay
 * external, so the module loads under nodejs_compat, and the guarded branch never calls it.
 */
const UNREACHABLE: readonly { importer: string; source: string; reason: string }[] = [
  {
    importer: '/node_modules/@authenio/xml-encryption/lib/utils.js',
    source: 'fs',
    reason: 'Unused upstream import; templates are bundled require calls, not filesystem reads',
  },
  {
    importer: '/node_modules/samlify/build/src/libsaml.js',
    source: 'fs',
    reason: 'Optional keyFile branch; the SSO plugin supplies inline certificates (G5)',
  },
  {
    importer: '/node_modules/samlify/build/src/metadata.js',
    source: 'fs',
    reason: 'Optional saveMetadata file export is not exposed by the SSO plugin',
  },
  {
    importer: '/node_modules/@earendil-works/pi-ai/dist/utils/provider-env.js',
    source: 'node:fs',
    reason: 'require() in a Bun-only fallback, behind `process.versions.bun`',
  },
  {
    importer: '/node_modules/@cloudflare/puppeteer/lib/index.js',
    source: 'node:fs',
    reason: 'Puppeteer 2 registers file callbacks here. Browser sessions use base64 screenshots and no file APIs',
  },
  {
    importer: '/node_modules/@cloudflare/computer/dist/index.js',
    source: 'node:fs',
    reason: 'Only WorkerBundle(path) reads uploaded /bundle modules from disk; Po gives Computer no mounts',
  },
  ...['node:child_process', 'node:fs', 'node:os'].map((source) => ({
    importer: '/node_modules/@anthropic-ai/sdk/internal/node.mjs',
    source,
    reason:
      'Reached only from the file-based credential chain and agent toolset; pi-ai always passes the key explicitly',
  })),
  ...['node:fs/promises', 'node:fs', 'node:child_process', 'node:readline'].map((source) => ({
    importer: '/node_modules/@anthropic-ai/sdk/tools/agent-toolset/node.mjs',
    source,
    reason: 'Dynamic import only from the beta EnvironmentWorker, which Po never constructs',
  })),
];

/**
 * pi-ai's loopback OAuth callback servers. The browser of a hosted user cannot reach a Worker's
 * loopback, so their `node:http` becomes a `createServer` that throws, and each flow takes its
 * existing fallback: a pasted code or a device code.
 */
const NO_LOOPBACK_IMPORTERS = [
  '/node_modules/@earendil-works/pi-ai/dist/auth/oauth/callback-server.js',
  '/node_modules/@earendil-works/pi-ai/dist/auth/oauth/openai-chatgpt.js',
];
const NO_LOOPBACK_ID = '\0po-edge-no-loopback';
const NO_LOOPBACK_MODULE = `export function createServer() {
  throw new Error('No loopback OAuth callback server on the edge');
}
`;

/**
 * Durable Objects run SQLite. The generated modules are matched by name because a migration history is plain data that
 * imports no driver. This is separate from BANNED_PACKAGES, which lint mirrors and applies to portable source.
 */
const POSTGRES =
  /^(?:@agimon-ai\/po-db-postgres|@electric-sql\/pglite|drizzle-orm\/(?:pg-core|node-postgres|pglite|postgres-js|neon-[a-z-]+|vercel-postgres))(?:\/|$)|(?:^|[/.])(?:models|migrations|schema)\.postgres(?:\.[cm]?[jt]s)?$|\/node_modules\/(?:pg|drizzle-orm\/pg-core|@electric-sql\/pglite)\/|\/po-db-postgres\//u;

/**
 * Drizzle's shared code imports its own pg-core in two places, only to ask whether a value is a PostgreSQL enum or
 * primary key. Here it never is, so the answer replaces the import and the Worker carries none of pg-core.
 */
const NO_POSTGRES_ID = '\0po-edge-no-postgres';
const NO_POSTGRES_MODULE = `export const isPgEnum = () => false;
export class PrimaryKeyBuilder {
  static [Symbol.for('drizzle:entityKind')] = 'PgPrimaryKeyBuilder';
}
`;
const asksForPostgres = (source: string, importer: string | undefined) =>
  /^\.\.?\/pg-core\/(?:columns\/enum|primary-keys)\.js$/u.test(source) &&
  /\/node_modules\/drizzle-orm\/(?:sql\/sql|relations)\.js$/u.test(importer ?? '');

function bannedReason(source: string, importer: string | undefined, resolved = false): string | undefined {
  const bare = source.startsWith('node:') ? source.slice('node:'.length) : source;
  if (!PORTABLE_NODE.has(bare) && (source.startsWith('node:') || BUILTINS.has(bare))) {
    // resolveId normalizes admitted bare builtins to node: specifiers.
    if (
      UNREACHABLE.some(
        (entry) =>
          (entry.source === source || (resolved && entry.source === bare)) && importer?.endsWith(entry.importer),
      )
    )
      return undefined;
    return `host-capability module "${source}"`;
  }
  if (POSTGRES.test(source)) return `PostgreSQL module "${source}"`;
  const pkg = BANNED_PACKAGES.find((name) => source === name || source.startsWith(`${name}/`));
  return pkg === undefined ? undefined : `Node-only package "${pkg}"`;
}

/**
 * Fails the build on any import workerd cannot run, printing the importer chain, and
 * externalises the pure Node builtins and `cloudflare:*`. Authoritative over the edge
 * typecheck, which `@types/node` references in dependency typings can leak through.
 * Must be the first plugin: it wraps resolution to record who imported whom.
 */
export function edgeGate(): Plugin {
  const parent = new Map<string, string>();
  const chain = (importer: string | undefined): string[] => {
    const out: string[] = [];
    for (let at = importer; at !== undefined && out.length < 50; at = parent.get(at))
      out.push(path.relative(REPO_ROOT, at));
    return out;
  };
  return {
    name: 'po-edge-gate',
    // CJS SAML dependencies require builtins. workerd has the ESM builtins but no ambient require.
    // Only literal node imports admitted by resolveId are rewritten, not arbitrary dynamic requires.
    renderChunk(code) {
      const imports = new Map<string, string>();
      const rewritten = code.replace(/__require\("(node:[^"]+)"\)/g, (_match, source: string) => {
        const name = imports.get(source) ?? `__poBuiltin${imports.size}`;
        imports.set(source, name);
        return name;
      });
      if (!imports.size) return undefined;
      return {
        code:
          [...imports].map(([source, name]) => `import * as ${name} from ${JSON.stringify(source)};`).join('\n') +
          '\n' +
          rewritten,
        map: null,
      };
    },
    // Rolldown's external option bypasses resolveId. Check resolved edges per importer
    // so an exempt SAML import cannot admit the same builtin for another module.
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        for (const importer of this.getModuleIds()) {
          const info = this.getModuleInfo(importer);
          if (!info) continue;
          for (const id of [...info.importedIds, ...info.dynamicallyImportedIds]) {
            const reason = bannedReason(id, importer, true);
            if (!reason) continue;
            this.error(`Edge build imports ${reason}.\nImporter chain:\n  ${chain(importer).join('\n  <- ')}`);
          }
        }
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk') continue;
          for (const id of [...chunk.imports, ...chunk.dynamicImports]) {
            if (Object.hasOwn(bundle, id) || id.startsWith('cloudflare:') || id.startsWith('node:')) continue;
            if (id.startsWith('./') && id.endsWith('.wasm') && bundle[id.slice(2)]?.type === 'asset') continue;
            this.error(`Unsupported Worker external "${id}" in ${chunk.fileName}`);
          }
        }
      },
    },
    async resolveId(source, importer, options) {
      if (source === 'node:http' && NO_LOOPBACK_IMPORTERS.some((file) => importer?.endsWith(file) === true))
        return NO_LOOPBACK_ID;
      if (asksForPostgres(source, importer)) return NO_POSTGRES_ID;
      const reason = bannedReason(source, importer);
      if (reason !== undefined)
        this.error(`Edge build imports ${reason}.\nImporter chain:\n  ${chain(importer).join('\n  <- ') || '(entry)'}`);
      if (source.startsWith('cloudflare:') || source.startsWith('node:') || BUILTINS.has(source))
        return {
          id: source.startsWith('cloudflare:') || source.startsWith('node:') ? source : `node:${source}`,
          external: true,
        };
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved && importer !== undefined && !parent.has(resolved.id)) parent.set(resolved.id, importer);
      return resolved;
    },
    load(id) {
      if (id === NO_POSTGRES_ID) return NO_POSTGRES_MODULE;
      return id === NO_LOOPBACK_ID ? NO_LOOPBACK_MODULE : undefined;
    },
  };
}

interface WorkspacePackage {
  readonly dir: string;
  readonly entries: Record<string, string>;
}

export interface SourceOptions {
  readonly personal?: boolean;
  readonly splitImages?: boolean;
  readonly splitProviders?: boolean;
  readonly splitCodeMode?: boolean;
  readonly resourceAssets?: Map<string, string>;
  sourceRoot?: string;
  plugins?: readonly string[];
  installedRoots?: ReadonlyMap<string, string>;
}

export function workspacePackages(options: SourceOptions = {}): Map<string, WorkspacePackage> {
  const out = new Map<string, WorkspacePackage>();
  for (const group of ['packages', 'layers']) {
    const groupDir = path.join(options.sourceRoot ?? REPO_ROOT, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const family of fs.readdirSync(groupDir)) {
      const familyDir = path.join(groupDir, family);
      if (!fs.statSync(familyDir).isDirectory()) continue;
      for (const name of fs.readdirSync(familyDir)) {
        const dir = path.join(familyDir, name);
        const manifest = path.join(dir, 'package.json');
        if (!fs.existsSync(manifest)) continue;
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name?: string };
        const entries = sourceEntries(dir);
        if (pkg.name !== undefined && entries !== undefined) out.set(pkg.name, { dir, entries });
      }
    }
  }
  for (const dir of options.plugins ?? []) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (!pkg.name || out.has(pkg.name)) throw new Error('Missing or duplicate plugin name: ' + pkg.name);
    out.set(pkg.name, { dir, entries: extensionSourceEntries(dir) });
  }
  return out;
}

/** Source behind each subpath, or undefined for packages that publish only `dist/`. */
function sourceEntries(dir: string): Record<string, string> | undefined {
  const exportsDir = path.join(dir, 'src/exports');
  const exportEntries = (): Record<string, string> => {
    const entries: Record<string, string> = {};
    for (const file of fs.readdirSync(exportsDir))
      if (file.endsWith('.ts') && !file.endsWith('.d.ts')) entries[file.slice(0, -3)] = `src/exports/${file}`;
    return entries;
  };
  // Published subpaths whose name differs from their built file (e.g. `./sub-path` -> `dist/subPath.mjs`).
  const addManifestAliases = (entries: Record<string, string>): Record<string, string> => {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      exports?: Record<string, { import?: unknown } | string>;
    };
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      const file = typeof target === 'object' ? target.import : undefined;
      const name = typeof file === 'string' ? /^\.\/dist\/(.+)\.mjs$/u.exec(file)?.[1] : undefined;
      const key = subpath === '.' ? 'index' : subpath.slice(2);
      if (name !== undefined && entries[name] !== undefined) entries[key] ??= entries[name];
    }
    return entries;
  };
  const runtime = path.join(dir, 'runtimeEntries.json');
  if (fs.existsSync(runtime)) {
    // po-core: named entries, plus `src/exports/<name>.ts` behind its `*` glob.
    const entries = exportEntries();
    for (const [name, value] of Object.entries(JSON.parse(fs.readFileSync(runtime, 'utf8')) as Record<string, unknown>))
      if (typeof value === 'string') entries[name] = value;
    return addManifestAliases(entries);
  }
  const config = path.join(dir, 'tsdown.config.ts');
  const configText = fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '';
  if (configText.includes('poExtension')) return extensionSourceEntries(dir);
  // Plain libraries: one subpath per `src/exports/<name>.ts` behind the `*` glob, plus any published
  // subpath whose name differs from its file (`./env/node` -> `dist/envNode.mjs` -> `src/exports/envNode.ts`).
  if (configText.includes("'*': 'src/exports/**/*.ts'") && fs.existsSync(exportsDir))
    return addManifestAliases(exportEntries());
  return undefined;
}

function splitSpecifier(source: string): [name: string, subpath: string] | undefined {
  if (!source.startsWith('@')) {
    const [name, ...rest] = source.split('/');
    return [name!, rest.join('/') || 'index'];
  }
  const [scope, name, ...rest] = source.split('/');
  return [`${scope}/${name}`, rest.length > 0 ? rest.join('/') : 'index'];
}

/**
 * Maps `@agimon-ai/<pkg>/<subpath>` to the package's source entry so `.edge` variants
 * inside it are reachable. po-core reads `runtimeEntries.json`; folder-routed extensions
 * read the po-build entry list. Other packages resolve normally to `dist/`.
 */
export function workspaceSources(options: SourceOptions = {}): Plugin {
  let packages: Map<string, WorkspacePackage> | undefined;
  return {
    name: 'po-workspace-sources',
    resolveId(source, importer) {
      const split = splitSpecifier(source);
      if (split === undefined) return undefined;
      packages ??= workspacePackages(options);
      const pkg = packages.get(split[0]);
      const entry = pkg?.entries[split[1]];
      if (pkg === undefined) {
        // Preserve pnpm's dependency isolation for source relocated into the kit.
        if (
          importer &&
          options.installedRoots &&
          !source.startsWith('.') &&
          !path.isAbsolute(source) &&
          !source.includes(':')
        ) {
          for (const [name, { dir }] of packages) {
            const installed = options.installedRoots.get(name);
            if (installed && importer.startsWith(dir + path.sep))
              return this.resolve(source, path.join(installed, 'package.json'), { skipSelf: true });
          }
        }
        return undefined;
      }
      if (entry === undefined) this.error(`No source entry for "${source}" in ${path.relative(REPO_ROOT, pkg.dir)}`);
      return path.join(pkg.dir, entry);
    },
  };
}

/**
 * Keeps `.wasm` imports as imports of a file copied next to the bundle, so wrangler turns them into
 * compiled modules (its default CompiledWasm rule). workerd cannot compile wasm from bytes, and
 * wrangler only applies the rule to specifiers ending in `.wasm`, not to package subpaths like
 * `@jitl/quickjs-wasmfile-release-sync/wasm`.
 */
export function wasmModules(): Plugin {
  const files = new Map<string, string>();
  return {
    name: 'po-wasm-modules',
    async resolveId(source, importer, options) {
      if (!source.endsWith('.wasm') && !source.endsWith('/wasm')) return undefined;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved === null || !resolved.id.endsWith('.wasm')) return undefined;
      const fileName = path.basename(resolved.id);
      const existing = files.get(fileName);
      if (existing !== undefined && existing !== resolved.id)
        this.error(`Two wasm modules share the file name ${fileName}: ${existing} and ${resolved.id}`);
      files.set(fileName, resolved.id);
      return { id: `./${fileName}`, external: true };
    },
    generateBundle() {
      for (const [fileName, file] of files) this.emitFile({ type: 'asset', fileName, source: fs.readFileSync(file) });
    },
  };
}

/** A checkout build can omit admitted optional layers without a runtime package downloader. */
function resolveSelection(selectionFile?: string, sourceRoot = REPO_ROOT) {
  const available: string[] = [...COMPOSED_PACKAGES, ...WEB_ONLY_PACKAGES];
  const bytes = selectionFile === undefined ? null : fs.readFileSync(selectionFile);
  const selection: unknown = bytes === null ? [] : JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(selection) || !selection.every((id): id is string => typeof id === 'string'))
    throw new Error('Plugin selection must be a JSON array of curated layer ids.');
  const catalogBytes = fs.readFileSync(path.join(sourceRoot, 'scripts/po-plugin-catalog.json'));
  const catalog = Schema.decodeUnknownSync(pluginCatalogSchema)(JSON.parse(catalogBytes.toString('utf8')));
  const admitted = catalog.layers.filter(({ packages }) =>
    packages.every(({ name }) => name !== undefined && available.includes(name)),
  );
  for (const id of selection) {
    if (id === 'llm')
      throw new Error(
        'Plugin layer llm is not admitted: the gateway requires a host. Use model-guidance when available.',
      );
    if (!admitted.some((layer) => layer.id === id))
      throw new Error(`Plugin layer ${id} is not admitted by this Worker build.`);
  }
  const optional = new Set(catalog.layers.flatMap(({ packages }) => packages.map(({ name }) => name)));
  const selected = new Set(
    admitted.filter(({ id }) => selection.includes(id)).flatMap(({ packages }) => packages.map(({ name }) => name)),
  );
  const packages = bytes === null ? available : available.filter((name) => !optional.has(name) || selected.has(name));
  return {
    schemaVersion: 1,
    layers: bytes === null ? null : [...new Set(selection)].sort(),
    selectionSha256: bytes === null ? null : sha256(bytes),
    catalogSha256: sha256(catalogBytes),
    serverPackages: COMPOSED_PACKAGES.filter((name) => packages.includes(name)),
    webPackages: packages,
  };
}

export function selectedPackages(selectionFile?: string): string[] {
  return resolveSelection(selectionFile).webPackages;
}

function sha256(bytes: Buffer | string) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Hash source inventories, including browser-only packages without server provenance. */
export async function buildComposition(selectionFile?: string, options: SourceOptions = {}) {
  const selection = resolveSelection(selectionFile, options.sourceRoot);
  if (options.personal) {
    const excluded = new Set([
      '@agimon-ai/po-voice',
      '@agimon-ai/po-style-system',
      '@agimon-ai/po-workflow',
      '@agimon-ai/po-log',
    ]);
    selection.serverPackages = selection.serverPackages.filter((name) => !excluded.has(name));
    selection.webPackages = selection.webPackages.filter((name) => !excluded.has(name));
  }
  const workspace = workspacePackages(options);
  for (const dir of options.plugins ?? []) {
    const { name, poServer } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    selection.webPackages.push(name);
    if (poServer) selection.serverPackages.push(name);
  }
  const fileSystem = createNodePlatform().env(REPO_ROOT);
  const contentRevisions: Record<string, string> = {};
  for (const name of selection.webPackages) {
    const { dir } = workspace.get(name)!;
    const files = await packageSourceFiles(dir, fileSystem);
    const hashes = files.map((file) => [file, sha256(fs.readFileSync(path.join(dir, file)))]);
    contentRevisions[name] = sha256(JSON.stringify(hashes));
  }
  return { ...selection, contentRevisions };
}

type Composition = Awaited<ReturnType<typeof buildComposition>>;
const MANIFEST = 'composition-manifest.json';

function compositionManifest(assets: string, composition: Composition) {
  const assetDigests: Record<string, string> = {};
  for (const file of fs.readdirSync(assets, { recursive: true, encoding: 'utf8' }).sort()) {
    if (file === MANIFEST) continue;
    const absolute = path.join(assets, file);
    const stat = fs.lstatSync(absolute);
    if (stat.isDirectory()) continue;
    if (!stat.isFile()) throw new Error('Unexpected public asset: ' + file);
    assetDigests[file.split(path.sep).join('/')] = sha256(fs.readFileSync(absolute));
  }
  return JSON.stringify({ ...composition, assetDigests });
}

export function writeCompositionManifest(assets: string, composition: Composition) {
  fs.writeFileSync(path.join(assets, MANIFEST), compositionManifest(assets, composition));
}

export function verifyCompositionManifest(assets: string, composition: Composition, expectedDigest?: string) {
  const manifest = fs.readFileSync(path.join(assets, MANIFEST), 'utf8');
  const digest = sha256(manifest);
  if (
    (expectedDigest !== undefined && digest !== expectedDigest) ||
    manifest !== compositionManifest(assets, composition)
  )
    throw new Error('Public composition or assets mismatch. Rebuild @agimon-ai/po-cloudflare with the same selection.');
  return digest;
}

const CAPABILITIES_MODULE = 'virtual:po-capabilities';
const SERVER_PACKAGES_MODULE = 'virtual:po-server-packages';
const PACKAGE_LOCALES_MODULE = 'virtual:po-package-locales';
const PLUGIN_CATALOG_MODULE = 'virtual:po-plugin-catalog';
const BUNDLE_MODULE = 'virtual:po-bundle';
const BUNDLE_ID = `\0${BUNDLE_MODULE}`;

/** Share ordered message keys across translations without changing the virtual module's public shape. */
function localeSource(packages: Record<string, Record<string, LocaleCatalog>>): string {
  const entries = Object.entries(packages).map(([name, catalogs]) => {
    const translations = Object.entries(catalogs);
    const keys = Object.keys(translations[0]![1]);
    const encoded = JSON.stringify(keys);
    const prefix = `${JSON.stringify(name)}:`;
    // Partial or differently ordered translations retain their own keys and their original order.
    if (
      translations.length < 2 ||
      !translations.every(([, catalog]) => JSON.stringify(Object.keys(catalog)) === encoded)
    )
      return prefix + JSON.stringify(catalogs);
    const columns = translations.map(([tag, catalog]) => [tag, Object.values(catalog)]);
    return (
      prefix +
      `((keys, columns) => Object.fromEntries(columns.map(([tag, values]) => [tag, Object.fromEntries(keys.map((key, i) => [key, values[i]]))])))(${encoded},${JSON.stringify(columns)})`
    );
  });
  return `{${entries.join(',')}}`;
}

function packageOf(file: string, packages: readonly { name: string; dir: string }[]) {
  return packages.find(({ dir }) => file.startsWith(`${dir}${path.sep}`));
}

/**
 * Makes package resources reachable without a filesystem:
 * - `import.meta.url` in a composed package's source becomes `bundle:///<pkg>/<relpath>`,
 *   where `<pkg>` is the package folder name;
 * - `virtual:po-bundle` default-exports `{ '/bundle/<pkg>/src/prompts/...': text }` for
 *   every composed package, which the edge `packageResource` variant reads. Shipped
 *   `templates/` (scaffold sources) are bundled the same way.
 * The composed list is explicit so the virtual module never depends on load order.
 */
export function bundleResources(
  composed: readonly string[],
  localeAssets?: Map<string, string>,
  options: SourceOptions = {},
): Plugin {
  const sourceRoot = options.sourceRoot ?? REPO_ROOT;
  let packages: { name: string; dir: string }[] | undefined;
  const resolve = () => {
    if (packages !== undefined) return packages;
    const all = workspacePackages(options);
    packages = composed.map((name) => {
      const pkg = all.get(name);
      if (pkg === undefined) throw new Error(`bundleResources: ${name} is not a workspace source package`);
      return { name: path.basename(pkg.dir), dir: pkg.dir };
    });
    return packages;
  };
  // Pi reads Copilot at startup. Its other catalogues are used by the lazy providers/all chunk.
  const catalogs = new Map<string, string>();
  if (options.resourceAssets) {
    const dir = path.join(
      path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-ai/providers/all'))),
      'data',
    );
    for (const file of fs.readdirSync(dir).sort()) {
      if (/^[a-z0-9-]+\.json$/.test(file) && file !== 'github-copilot.json')
        catalogs.set(path.join(dir, file), `models/${file}`);
    }
  }
  return {
    name: 'po-bundle-resources',
    resolveId(source) {
      if (source === BUNDLE_MODULE) return BUNDLE_ID;
      if (source === PACKAGE_LOCALES_MODULE) return source;
      if (source === CAPABILITIES_MODULE || source === PLUGIN_CATALOG_MODULE || source === SERVER_PACKAGES_MODULE)
        return source;
      return undefined;
    },
    load(id) {
      const catalog = catalogs.get(id);
      if (catalog)
        return {
          moduleType: 'js',
          code: `import files from 'virtual:po-bundle'; export default JSON.parse(files[${JSON.stringify(catalog)}]);`,
        };
      if (id === SERVER_PACKAGES_MODULE || id === PACKAGE_LOCALES_MODULE)
        return (async () => {
          const all = workspacePackages(options);
          const revisions: Record<string, string | null> = {};
          const localePacks: Record<string, string> = {};
          for (const name of composed) {
            const file = path.join(all.get(name)!.dir, 'package.json');
            this.addWatchFile(file);
            const tag: unknown = JSON.parse(fs.readFileSync(file, 'utf8')).poLocale;
            if (tag === undefined) continue;
            if (typeof tag !== 'string') throw new Error(`${file}: invalid poLocale`);
            localePacks[name] = tag;
          }
          if (id === PACKAGE_LOCALES_MODULE) {
            const packageLocales: Record<string, Record<string, LocaleCatalog>> = {};
            for (const name of composed) {
              const root = all.get(name)!.dir;
              for (const tag of new Set(Object.values(localePacks))) {
                const messages = await aggregateLocale([root], tag, async () => {
                  const file = path.join(root, 'locales', `${tag}.json`);
                  if (!fs.existsSync(file)) return undefined;
                  this.addWatchFile(file);
                  return fs.readFileSync(file, 'utf8');
                });
                if (Object.keys(messages).length > 0) (packageLocales[name] ??= {})[tag] = messages;
              }
            }
            if (localeAssets) {
              const paths: Record<string, string> = {};
              for (const tag of new Set(Object.values(localePacks))) {
                const body = JSON.stringify(
                  Object.fromEntries(
                    Object.entries(packageLocales).flatMap(([name, byTag]) => (byTag[tag] ? [[name, byTag[tag]]] : [])),
                  ),
                );
                const file = createHash('sha256').update(body).digest('hex') + '.json';
                localeAssets.set(file, body);
                paths[tag] = '/po-locales/' + file;
              }
              return 'export const packageLocales = {}; export const localePaths = ' + JSON.stringify(paths) + ';';
            }
            return `export const packageLocales = ${localeSource(packageLocales)}; export const localePaths = undefined;`;
          }
          const fileSystem = createNodePlatform().env(REPO_ROOT);
          const payload = async (dir: string): Promise<RuntimePackageContent> => {
            const files = await packageSourceFiles(dir, fileSystem);
            for (const file of files) this.addWatchFile(path.join(dir, file));
            this.addWatchFile(path.join(dir, 'package.json'));
            this.addWatchFile(path.join(dir, 'dist/po-runtime-identity.json'));
            return { root: dir, files, source: true };
          };
          const importers = await Promise.all(
            composed.map(async (name) => {
              const file = path.join(all.get(name)!.dir, 'package.json');
              this.addWatchFile(file);
              const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
              if (!manifest.poServer) return [];
              // Current source must match emitted universal provenance before it can
              // share identity with a verified Node distribution of the same package.
              revisions[name] = await packageContentRevision({
                files: fileSystem,
                root: await payload(all.get(name)!.dir),
                resolveDependency: async (dependency, from) => {
                  if (BUILTINS.has(dependency) || dependency.startsWith('node:')) return 'platform';
                  const workspace = all.get(dependency);
                  if (workspace) return payload(workspace.dir);
                  // Relocated source has no node_modules. Resolve its external dependencies
                  // from the same installed package used by workspaceSources.
                  const owner =
                    from.source && options.installedRoots
                      ? JSON.parse(fs.readFileSync(path.join(from.root, 'package.json'), 'utf8')).name
                      : undefined;
                  const require = createRequire(
                    path.join(options.installedRoots?.get(owner) ?? from.root, 'package.json'),
                  );
                  for (const directory of require.resolve.paths(dependency) ?? []) {
                    const manifest = path.join(directory, dependency, 'package.json');
                    if (!fs.existsSync(manifest)) continue;
                    const root = fs.realpathSync(path.dirname(manifest));
                    this.addWatchFile(manifest);
                    if (!dependency.startsWith('@agimon-ai/po-')) return { root };
                    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { files?: string[] };
                    const files = await packageContentFiles(root, ['dist', ...(pkg.files ?? [])], fileSystem);
                    for (const file of files) this.addWatchFile(path.join(root, file));
                    this.addWatchFile(path.join(root, 'dist/po-runtime-identity.json'));
                    return { root, files };
                  }
                  return null;
                },
              });
              const entry =
                name === '@agimon-ai/po-browse'
                  ? `async () => ({ default: (await import('@agimon-ai/po-browse/edge')).edgeBrowsePlugin })`
                  : name === '@agimon-ai/po-style-system'
                    ? `() => import('@agimon-ai/po-style-system/portable')`
                    : `() => import(${importLiteral(`${name}/extensions/server`)})`;
              if (manifest.poServer.migrations) {
                const dir = all.get(name)!.dir;
                const { migrations } = declaredServerPackagesOf(dir, manifest)[0]!;
                // A combined module would carry PostgreSQL into the Worker.
                if (migrations?.version !== 2)
                  throw new Error(
                    `${name} bundles every database dialect together. Rebuild it with split model files.`,
                  );
                const installed = fs.realpathSync(options.installedRoots?.get(name) ?? dir);
                const { models, migrations: history, checksums } = migrations.dialects.sqlite!;
                const loader = (dist: string) => {
                  const built = fs.realpathSync(path.resolve(installed, dist));
                  if (!built.startsWith(installed + path.sep)) throw new Error('Migration entry escapes package');
                  this.addWatchFile(built);
                  return `() => import(${importLiteral(built)})`;
                };
                const sqlite = {
                  ...migrations,
                  namespaces: migrations.namespaces.map(({ prefix }) => ({ prefix, dialects: ['sqlite'] })),
                  dialects: { sqlite: { models, migrations: history, checksums } },
                };
                return [
                  `${JSON.stringify(name)}: Object.assign(${entry}, { migrations: ${JSON.stringify(sqlite)}, loadMigrations: ${loader(history)}, loadModels: ${loader(models)} })`,
                ];
              }
              return [`${JSON.stringify(name)}: ${entry}`];
            }),
          );
          return `export const contentRevisions = ${JSON.stringify(Object.fromEntries(Object.entries(revisions).sort(([a], [b]) => a.localeCompare(b))))}; export const localePacks = ${JSON.stringify(localePacks)}; export default {${importers.flat().join(',')}};`;
        })();
      if (id === PLUGIN_CATALOG_MODULE) {
        const file = path.join(sourceRoot, 'scripts/po-plugin-catalog.json');
        this.addWatchFile(file);
        const catalog = Schema.decodeUnknownSync(pluginCatalogSchema)(JSON.parse(fs.readFileSync(file, 'utf8')));
        const included = new Set(composed);
        const layers = catalog.layers.flatMap(({ packages, ...layer }) =>
          packages.length > 0 && packages.every(({ name }) => name !== undefined && included.has(name))
            ? [{ ...layer, packages: packages.map(({ name }) => name!), installed: true, installable: false }]
            : [],
        );
        return `export default ${JSON.stringify({ layers, supportedScopes: ['host'] })};`;
      }
      if (id === CAPABILITIES_MODULE)
        return (async () => {
          const hash = (value: string) => createHash('sha256').update(value).digest('hex');
          const packages = await Promise.all(
            resolve()
              .filter(({ dir }) =>
                Boolean(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).poServer),
              )
              .map(async ({ dir }) => {
                const file = path.join(dir, 'package.json');
                this.addWatchFile(file);
                const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as {
                  name: string;
                  version: string;
                  poServer?: { federation?: { operations?: Record<string, unknown> }; contracts?: { dist?: string } };
                };
                const declared = pkg.poServer?.federation?.operations;
                let operations: { scope: 'host' | 'workspace' | 'session'; names: string[] }[] = [];
                if (declared !== undefined) {
                  const candidate =
                    declared && typeof declared === 'object' && !Array.isArray(declared)
                      ? Object.entries(declared).map(([scope, names]) => ({ scope, names }))
                      : undefined;
                  // A package synced before the rename keys its allowlist 'global'; hosts advertise 'host'.
                  if (validCapabilityOperations(candidate)) operations = normalizeFederationOperations(candidate);
                  else this.warn(`Invalid federation operations for ${pkg.name}; advertising no operations`);
                }
                let contract = `${pkg.name}@${pkg.version}`;
                const installed = options.installedRoots?.get(pkg.name) ?? dir;
                const contractFile = pkg.poServer?.contracts?.dist;
                if (
                  contractFile &&
                  contractFile.startsWith('./') &&
                  !contractFile.includes('..') &&
                  fs.existsSync(path.join(installed, contractFile))
                ) {
                  this.addWatchFile(path.join(installed, contractFile));
                  try {
                    contract = canonicalContractJson(
                      (await import(pathToFileURL(path.join(installed, contractFile)).href)).default,
                    );
                  } catch (error) {
                    const reason = error instanceof Error ? error.message : String(error);
                    this.warn(
                      `Unreadable contract ${contractFile} for ${pkg.name}: ${reason}; using name@version fingerprint`,
                    );
                  }
                }
                return { name: pkg.name, version: pkg.version, contractFingerprint: hash(contract), operations };
              }),
          );
          // Browser-only packages are local shell assets, not remotely mountable server capabilities.
          return `export default ${JSON.stringify({ packages, templates: [] })};`;
        })();
      if (id !== BUNDLE_ID) return undefined;
      const files: Record<string, string> = {};
      for (const { name, dir } of resolve()) {
        for (const folder of ['src/prompts', 'templates']) {
          const root = path.join(dir, folder);
          if (!fs.existsSync(root)) continue;
          for (const relative of fs.readdirSync(root, { encoding: 'utf8', recursive: true })) {
            const posix = relative.split(path.sep).join('/');
            // Skip repo-local test scripts (e.g. scaffold.test.mjs); .liquid template tests remain included.
            if (/\.test\.(?:[cm]?js|tsx?)$/.test(posix)) continue;
            const absolute = path.join(root, relative);
            if (!fs.statSync(absolute).isFile()) continue;
            this.addWatchFile(absolute);
            files[`/bundle/${name}/${folder}/${posix}`] = fs.readFileSync(absolute, 'utf8');
          }
        }
      }
      if (options.resourceAssets) {
        for (const [file, key] of catalogs) {
          this.addWatchFile(file);
          files[key] = fs.readFileSync(file, 'utf8');
        }
        const body = JSON.stringify(files);
        const digest = sha256(body);
        options.resourceAssets.set(`${digest}.json`, body);
        return `export const resourceDigest = '${digest}'; export default {};`;
      }
      return `export default ${JSON.stringify(files)};`;
    },
    transform(code, id) {
      if (!code.includes('import.meta.url')) return undefined;
      const pkg = packageOf(id, resolve());
      if (pkg === undefined) return undefined;
      const url = `bundle:///${pkg.name}/${path.relative(pkg.dir, id).split(path.sep).join('/')}`;
      return { code: code.replaceAll('import.meta.url', JSON.stringify(url)), map: null };
    },
  };
}

/** Measure the emitted Worker implementation used by host-owned runtime plugin adapters. */
export function runtimePluginRevision(): Plugin {
  const marker = '__PO_MEASURED_RUNTIME_REVISION__';
  return {
    name: 'po-runtime-plugin-revision',
    generateBundle(_options, bundle) {
      const hash = createHash('sha256');
      for (const [name, output] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
        if (name.endsWith('.map')) continue;
        hash.update(JSON.stringify(name));
        hash.update(output.type === 'chunk' ? output.code : output.source);
      }
      const revision = hash.digest('hex');
      for (const output of Object.values(bundle)) {
        if (output.type === 'chunk') output.code = output.code.replaceAll(marker, revision);
      }
    },
  };
}

/** Resolve and plugin options shared by the Worker build and its fixture tests. */
export function edgeInputOptions(
  composed: readonly string[],
  localeAssets?: Map<string, string>,
  options: SourceOptions = {},
) {
  return {
    plugins: [
      edgeGate(),
      // Bare imports of the generated entry resolve from this package, whatever app builds the Worker.
      poHostPlugin({
        target: 'cloudflare',
        platformModule: './src/composition/platform.ts',
        resolutionAnchor: import.meta.filename,
      }),
      {
        name: 'po-private-services',
        resolveId(source: string, importer?: string) {
          if (options.splitCodeMode && source === './isolate' && importer?.endsWith('/src/composition/platform.ts'))
            return fileURLToPath(import.meta.resolve('./src/composition/isolateBinding.ts'));
          if (
            options.splitImages &&
            source === '@agimon-ai/po-agent/images/cloudflare' &&
            !importer?.endsWith('/src/bin/images.ts')
          )
            return fileURLToPath(import.meta.resolve('./src/composition/imageBinding.ts'));
          // Pi uses relative imports; the custom provider runtime imports the public lazy factories.
          if (
            !options.splitProviders ||
            (!source.startsWith('@earendil-works/pi-ai/') && !importer?.includes('/@earendil-works/pi-ai/dist/'))
          )
            return undefined;
          const adapter =
            /\/api\/(anthropic-messages|azure-openai-responses|google-generative-ai|google-interactions|google-vertex|openai-completions|openai-responses)\.lazy(?:\.js)?$/;
          if (adapter.test(source)) return fileURLToPath(import.meta.resolve('./src/composition/providerBinding.ts'));
          return undefined;
        },
      },
      workspaceSources(options),
      wasmModules(),
      bundleResources(composed, localeAssets, options),
      runtimePluginRevision(),
    ],
    inputOptions: {
      resolve: {
        extensions: EDGE_EXTENSIONS,
        conditionNames: EDGE_CONDITIONS,
        mainFields: ['browser', 'module', 'main'],
        // liquidjs maps its Node entry to the browser build only through an object `browser` field, which the
        // resolver does not apply; its Node build imports fs.
        alias: {
          liquidjs: 'liquidjs/dist/liquid.browser.mjs',
          ...VIRTUAL_WORKER_ALIASES,
        },
      },
    },
  };
}
