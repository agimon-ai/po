// sync: Exported poExtension/extensionSourceEntries and the host customExports callback retain synchronous contracts.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { GENERATED_DIR, MODEL_DIALECTS, SERVER_DIST } from '../../constants/layout';
import { generateExtension } from '../generate';
import type { GenerateOptions } from '../generate/type';
import type { GeneratedModels } from '../modelCodegen';
import { dialectDist, dialectEntry } from '../modelCodegen/routes';
import { renderMcpWidgets } from '../renderMcpWidgets';
import { diDriverGatePlugin, frontendExternal } from '../rolldownHost';
import type { RolldownPlugin } from '../rolldownHost/type';
import { readServerContracts } from '../serverContracts';
import { removeServerGraph, writeServerGraph } from '../serverGraph';
import { writeManifest, writeMcpManifest } from '../syncManifest';
import { unistylesBabel } from '../unistylesBabel';
import type { UnistylesBabelPlugin } from '../unistylesBabel/type';
import { readWebMetadata } from '../webMetadata';
import { packagePublication, recoverPublication, rewriteStageExportPaths } from './sync';

interface EmittedFile {
  readonly type: 'asset' | 'chunk';
  readonly id?: string;
  readonly name?: string;
  readonly fileName?: string;
  readonly source?: Buffer;
}

interface QueryAssetPlugin {
  readonly name: string;
  resolveId(source: string, importer: string | undefined): string | { id: string; external: true } | undefined;
  load(this: { emitFile(file: EmittedFile): string }, id: string): string | undefined | Promise<string | undefined>;
}

/** The shape a tsdown config needs from this preset, without importing tsdown's types. */
interface BrowserPresetConfig {
  entry: Record<string, string>;
  outDir?: string;
  clean: boolean;
  dts: false;
  exports: boolean;
  format: 'esm'[];
  platform: 'browser';
  fixedExtension: boolean;
  external: (id: string) => boolean;
  plugins: [QueryAssetPlugin, ...RolldownPlugin[]];
  sourcemap: boolean;
  unbundle: boolean;
  tsconfig: string;
  hooks?: PresetConfig['hooks'];
}

/** The separately bundled native half, shaped like the browser one. */
interface NativePresetConfig extends Omit<BrowserPresetConfig, 'platform' | 'plugins' | 'external'> {
  platform: 'neutral';
  deps: {
    neverBundle: (id: string, importer?: string) => boolean;
    alwaysBundle: RegExp[];
  };
  plugins: [UnistylesBabelPlugin, ...RolldownPlugin[]];
}

interface GeneratedExports {
  customExports: (exports: Record<string, unknown>, context?: { pkg: object }) => Record<string, unknown>;
}

interface BasePresetConfig {
  entry: Record<string, string>;
  outDir?: string;
  clean: boolean;
  dts: false | { incremental: boolean; parallel: boolean; eager: boolean; tsgo?: { path: string } };
  write?: false;
  plugins: (QueryAssetPlugin | RolldownPlugin)[];
  exports: boolean | GeneratedExports;
  format: { esm: Record<string, never>; cjs?: { dts: false; plugins?: RolldownPlugin[] } };
  platform: 'node';
  deps: { neverBundle: RegExp[] };
  sourcemap: boolean;
  unbundle: boolean;
  outExtensions: ({ format }: { format: string }) => {
    js: string;
    dts: string;
  };
}

interface PresetConfig extends BasePresetConfig {
  hash?: 'content';
  minify?: boolean;
  hooks?: { 'build:done': () => void | Promise<void> };
}

/**
 * Mode A plugin ABI: a Node plugin bundle imports `effect` and the ABI subpath from the host's one
 * copy, so `Context` keys, tags and errors are shared. Listed explicitly because an extension may
 * reach `effect` only through po-core and never declare it, which would otherwise inline a second
 * copy. The Worker build has no such seam: it bundles every package into one module graph, so
 * `effect` is bundled and tree-shaken there exactly once.
 */
const SHARED_RUNTIME_MODULES: readonly RegExp[] = [
  /^effect(?:\/|$)/u,
  /^@agimon-ai\/po-core\/pluginAbi$/u,
  /^@agimon-ai\/po-di(?:\/|$)/u,
  /^@agimon-ai\/po-core\/serverTransaction$/u,
];

const DEFAULT_EXPORTS_DIR = 'src/exports';
const API_CONTRACTS_ENTRY = 'apiContracts';

/** `src/exports/apiContracts.ts` becomes the `apiContracts` entry; index keeps its name. */
function exportEntries(packageDir: string, exportsDir: string): Record<string, string> {
  const absolute = path.join(packageDir, exportsDir);
  if (!fs.existsSync(absolute)) return {};
  const entries: Record<string, string> = {};
  for (const file of fs.readdirSync(absolute)) {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
    const stem = file.slice(0, -'.ts'.length);
    entries[stem] = `${exportsDir}/${file}`;
  }
  return entries;
}

/**
 * Source file behind each published subpath of a folder-routed extension, keyed like
 * tsdown entries (`index`, `apiContracts`, `extensions/server`). Read from disk without
 * regenerating, so `generated/server.ts` must already exist. The private Worker build
 * uses this to bundle workspace sources instead of `dist/`, `effect` included (see
 * `SHARED_RUNTIME_MODULES` for why the Node build keeps it external instead).
 */
export function extensionSourceEntries(
  packageDir: string,
  exportsDir: string = DEFAULT_EXPORTS_DIR,
): Record<string, string> {
  const generated = [
    ['extensions/server', `${GENERATED_DIR}/server.ts`],
    ...MODEL_DIALECTS.flatMap((dialect) =>
      (['models', 'migrations'] as const).map((kind) => [`extensions/${kind}.${dialect}`, dialectEntry(kind, dialect)]),
    ),
  ] as const;
  return {
    ...exportEntries(packageDir, exportsDir),
    ...Object.fromEntries(generated.filter(([, file]) => fs.existsSync(path.join(packageDir, file!)))),
  };
}

/** Static resources receive package export entries without becoming tsdown inputs. */
function resourceEntries(
  packageDir: string,
  directory: string,
  matches: (relative: string) => boolean,
): Record<string, string> {
  const root = path.join(packageDir, directory);
  if (!fs.existsSync(root)) return {};
  const entries: Record<string, string> = {};
  for (const relative of fs.readdirSync(root, { encoding: 'utf8', recursive: true })) {
    if (!matches(relative)) continue;
    const normalized = relative.split(path.sep).join('/');
    entries[`./${directory}/${normalized}`] = `./${directory}/${normalized}`;
  }
  return entries;
}

/** Preserves declared resources and discovers default skill and theme resource exports. */
function staticExports(packageDir: string): Record<string, unknown> {
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  const declared =
    manifest.exports !== null && typeof manifest.exports === 'object' && !Array.isArray(manifest.exports)
      ? Object.fromEntries(Object.entries(manifest.exports).filter(([, target]) => typeof target === 'string'))
      : {};
  return {
    ...resourceEntries(packageDir, 'skills', (relative) => path.basename(relative) === 'SKILL.md'),
    ...resourceEntries(packageDir, 'themes', (relative) => relative.endsWith('.json')),
    ...declared,
  };
}
/**
 * One tsdown config for a folder-routed extension.
 *
 * Entries come from the tree rather than a hand-written list, and the manifest
 * blocks that restate the tree are written after the build rather than kept in
 * step by hand. Browser contributions are emitted through a second bundled
 * config because their routed source is not published.
 */
export interface ExtensionPresetOptions extends GenerateOptions {
  /** Extra tsdown entries beyond the derived ones. */
  readonly entry?: Record<string, string>;
  /** Public export modules, package-relative. Defaults to `src/exports`. */
  readonly exportsDir?: string;
  /** Bridge the import-only Pi coding agent in Node CommonJS output. */
  readonly piCodingAgentInterop?: boolean;
}

/**
 * Implements the Vite query imports extension browser code already uses.
 *
 * `?url` copies an opaque asset and `?worker&url` emits a separately bundled
 * worker chunk. Rolldown then replaces its file reference with an URL relative
 * to the extension bundle, which remains valid when the cockpit composes it.
 *
 * Assets get an explicit content-hashed `fileName`: Rolldown numbers name-only
 * files in emission order, which parallel loads shuffle, so the reference baked
 * into source maps changed between builds and failed the release integrity check.
 */
export function queryAssetPlugin(): QueryAssetPlugin {
  return {
    name: 'po-query-assets',
    resolveId(source, importer) {
      if (importer !== undefined && source.startsWith('.') && source.endsWith('.css')) {
        // A plugin's own stylesheet stays an import, relative to the bundle, for the cockpit's
        // global build to compile. ponytail: it points at the source file, so a published
        // package lists it in `files`; emit it as an asset if that ever proves fragile.
        return { id: path.resolve(path.dirname(importer.split('?')[0] as string), source), external: true };
      }
      const queryAt = source.indexOf('?');
      if (queryAt < 0 || importer === undefined || !source.startsWith('.')) return undefined;
      const importerFile = importer.split('?')[0] as string;
      return `${path.resolve(path.dirname(importerFile), source.slice(0, queryAt))}${source.slice(queryAt)}`;
    },
    async load(id) {
      const queryAt = id.indexOf('?');
      if (queryAt < 0) return undefined;
      const file = id.slice(0, queryAt);
      const query = new URLSearchParams(id.slice(queryAt + 1));
      if (!query.has('url')) return undefined;
      const extension = path.extname(file);
      if (query.has('worker')) {
        // ponytail: a worker chunk keeps a name-only reference, stable while a package has one
        // worker. Give it a fixed fileName if a package ever emits several.
        const reference = this.emitFile({ type: 'chunk', id: file, name: path.basename(file, extension) });
        return `export default import.meta.ROLLUP_FILE_URL_${reference};`;
      }
      const source = await fsPromises.readFile(file);
      const hash = createHash('sha256').update(source).digest('base64url').slice(0, 8);
      const fileName = `assets/${path.basename(file, extension)}-${hash}${extension}`;
      const reference = this.emitFile({ type: 'asset', fileName, source });
      return `export default import.meta.ROLLUP_FILE_URL_${reference};`;
    },
  };
}

/** The separately bundled browser half of a routed extension. */
function browserConfig(target: 'web' | 'mcp-ui' = 'web'): BrowserPresetConfig {
  return {
    entry: { [`extensions/${target}`]: `${GENERATED_DIR}/${target}.ts` },
    clean: false,
    // No declarations. Nothing imports this as a typed module: it has no
    // export subpath, and the cockpit consumes it as a bundle. The browser
    // half is still typechecked, by tsconfig.web.json in the typecheck script.
    dts: false,
    exports: false,
    format: ['esm'],
    platform: 'browser',
    // platform browser turns tsdown's fixedExtension off, which would emit
    // .js. The manifest names .mjs like the other two entries, so ask for it.
    fixedExtension: true,
    // Every bare specifier stays external and the cockpit resolves it, which
    // is what keeps one React and one store in the page no matter how many
    // plugins are installed. An allowlist would have to be kept in step with
    // the cockpit's; this cannot drift.
    //
    // A predicate rather than a pattern: rolldown tests `external` against the
    // resolved id, so /^[^.]/ also matches the absolute path of this package's
    // own routed file and would leave a dangling import to unbuilt .tsx.
    external: frontendExternal,
    plugins: [queryAssetPlugin(), diDriverGatePlugin()],
    sourcemap: true,
    // Bundled, unlike the node half. Unbundling would emit an import to the
    // routed source file, which is not published and is .tsx besides. One
    // module with only bare specifiers external is what the cockpit wants.
    unbundle: false,
    // Browser routes are excluded from the node tsconfig. Every browser-capable
    // extension owns this focused config for its matching typecheck.
    tsconfig: target === 'web' ? 'tsconfig.web.json' : 'tsconfig.mcp.json',
  };
}

/**
 * The separately bundled native half of a routed extension.
 *
 * Neutral rather than browser: React Native has neither the DOM nor Node, so
 * no condition set fits it better, and every bare specifier stays external
 * except `effect` (used by browser-safe `src/dataTypes/` tagged error classes
 * such as `Data.TaggedError`, which are not part of the native host module map
 * and tree-shake cleanly into the plugin bundle). The CLI bundles this module
 * into the signed composition and refuses any remaining import outside the
 * native host module list.
 */
const NATIVE_BUNDLED_MODULES = /^effect(?:\/|$)/u;

function nativeConfig(packageDir: string): NativePresetConfig {
  return {
    entry: { 'extensions/native': `${GENERATED_DIR}/native.ts` },
    clean: false,
    dts: false,
    exports: false,
    format: ['esm'],
    platform: 'neutral',
    fixedExtension: true,
    // The same predicate as the browser half, for the same reason: the host
    // supplies React, React Native and Unistyles, one copy each. Effect data
    // helpers are opted back into the bundle via alwaysBundle so plugins stay
    // compatible with existing native host shells whose module map omits `effect`.
    deps: {
      neverBundle: (id, importer) => frontendExternal(id, importer) && !NATIVE_BUNDLED_MODULES.test(id),
      alwaysBundle: [NATIVE_BUNDLED_MODULES],
    },
    plugins: [unistylesBabel(packageDir), diDriverGatePlugin()],
    sourcemap: true,
    unbundle: false,
    // Native routes import react-native, which the DOM-typed web config must
    // not see, so they typecheck under their own config.
    tsconfig: 'tsconfig.native.json',
  };
}

/**
 * tsrs (the Rust TypeScript 7 port) takes tsgo's CLI flags and emits the same declarations
 * about twice as fast. Without tsrs installed the dts plugin keeps its own tsgo.
 * ponytail: bin/tsrs is a Node launcher, which spawn cannot run on Windows, so Windows keeps tsgo.
 * Resolve the platform binary instead if Windows builds matter.
 */
function tsrsBinary(packageDir: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    const manifest = createRequire(path.join(packageDir, 'package.json')).resolve('tsrs/package.json');
    return path.join(path.dirname(manifest), 'bin', 'tsrs');
  } catch {
    return undefined;
  }
}
/**
 * Pi publishes only an `import` export condition, so bare `require()` calls cannot resolve and every CJS entry
 * reaching it would fail to load. CJS chunks require a sibling ESM re-export instead (Node >=24 loads it through
 * `require(esm)`).
 */
export function requireEsmInterop(): RolldownPlugin {
  const specifier = '@earendil-works/pi-coding-agent';
  const fileName = 'interop/piCodingAgent.mjs';
  const marker = 'po-build-pi-coding-agent-interop';
  return {
    name: 'po-build-require-esm-interop',
    resolveId: {
      // Before tsdown marks the bare specifier external.
      order: 'pre',
      handler(source) {
        return source === specifier ? { id: marker, external: true } : null;
      },
    },
    async renderChunk(code, chunk) {
      if (!code.includes(marker)) return null;
      const { Rolldown } = await import('tsdown');
      // The source and emitted chunk may sit at different depths, especially in bundled plugin entries.
      const relative = path.posix.relative(path.posix.dirname(chunk.fileName), fileName);
      const shim = relative.startsWith('.') ? relative : `./${relative}`;
      const matches = code.matchAll(/(["'])po-build-pi-coding-agent-interop\1/gu);
      let transformed: InstanceType<typeof Rolldown.RolldownMagicString> | undefined;
      for (const match of matches) {
        transformed ??= new Rolldown.RolldownMagicString(code);
        transformed.overwrite(match.index, match.index + match[0].length, JSON.stringify(shim));
      }
      return transformed ? { code: transformed } : null;
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName, source: `export * from '${specifier}';\n` });
    },
  };
}

const DIALECT_ARTIFACTS = {
  migrations: { type: 'readonly DbMigrationContribution[]', name: 'DbMigrationContribution' },
  models: { type: 'Readonly<Record<string, DbDialectModel>>', name: 'DbDialectModel' },
} as const;
type DialectArtifact = keyof typeof DIALECT_ARTIFACTS;

/** One subpath per dialect, so a host can import a trusted package's database without its other dialects. */
function dialectExports(database: GeneratedModels | undefined): Record<string, unknown> {
  if (!database) return {};
  return Object.fromEntries(
    database.dialects.flatMap((dialect) =>
      (Object.keys(DIALECT_ARTIFACTS) as DialectArtifact[]).map((kind) => {
        const file = dialectDist(kind, dialect);
        return [`./extensions/${kind}.${dialect}`, { types: file.replace(/mjs$/u, 'd.mts'), default: file }];
      }),
    ),
  );
}

/** Every artifact of a kind has the same type, so no declaration build is needed. */
function dialectDeclaration(kind: DialectArtifact, dialect: string): RolldownPlugin {
  const { type, name } = DIALECT_ARTIFACTS[kind];
  return {
    name: 'po-dialect-declaration',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: `extensions/${kind}.${dialect}.d.mts`,
        source: `import type { ${name} } from '@agimon-ai/po-db/model';\ndeclare const ${kind}: ${type};\nexport default ${kind};\n`,
      });
    },
  };
}

export function poExtension(
  options: ExtensionPresetOptions = { packageDir: process.cwd() },
): PresetConfig | (PresetConfig | BrowserPresetConfig | NativePresetConfig)[] {
  const packageDir = options.packageDir ?? process.cwd();
  if (!options.check) recoverPublication(packageDir);
  const result = generateExtension({ ...options, packageDir, check: options.check ?? false });

  for (const notice of result.notices) process.stderr.write(`[po-build] ${notice.path}: ${notice.message}\n`);

  const { database } = result;
  const mcpOnly = options.target === 'mcp';
  const owner: 'mcp' | 'normal' = mcpOnly ? 'mcp' : 'normal';
  const emptyMcp = mcpOnly && !result.targets.includes('mcp');
  const emptyEntry = '\0po-empty-extension';
  const tsrs = tsrsBinary(packageDir);
  const entry: Record<string, string> = mcpOnly
    ? result.targets.includes('mcp')
      ? { 'extensions/mcp': `${GENERATED_DIR}/mcp.ts` }
      : { 'extensions/mcp': emptyEntry }
    : {
        ...exportEntries(packageDir, options.exportsDir ?? DEFAULT_EXPORTS_DIR),
        ...(result.targets.includes('server') ? { 'extensions/server': `${GENERATED_DIR}/server.ts` } : {}),
        ...options.entry,
      };

  const emptyBuild = emptyMcp || (result.targets.length === 0 && Object.keys(entry).length === 0);
  if (emptyBuild && !mcpOnly) entry['extensions/server'] = emptyEntry;
  // Stage outputs in a sibling directory so dist/ stays complete while tsdown builds.
  // Keeping the same depth as dist/ preserves relative sourcemap and asset paths.
  const stageDirName =
    !options.check && !emptyBuild ? `.po-dist-stage-${process.pid}-${randomBytes(4).toString('hex')}` : undefined;
  const stageDir = stageDirName !== undefined ? path.join(packageDir, stageDirName) : undefined;
  const publication = packagePublication(packageDir, stageDir, owner, emptyBuild);
  const baseNode: Omit<BasePresetConfig, 'entry' | 'unbundle'> = {
    ...(stageDirName !== undefined ? { outDir: stageDirName } : {}),
    // MCP shares dist/ with the normal build, so neither build may erase the other.
    clean: false,
    dts: emptyBuild
      ? false
      : { incremental: true, parallel: false, eager: true, ...(tsrs ? { tsgo: { path: tsrs } } : {}) },
    // tsdown rejects both an empty entry and an empty config array. A virtual
    // input completes its normal lifecycle without publishing an empty facet.
    ...(emptyBuild ? { write: false as const } : {}),
    // An extension receives host services by injection, so it never bundles a host driver.
    plugins: [
      diDriverGatePlugin(),
      {
        name: 'po-type-only-entry',
        renderChunk(code, chunk, output) {
          // Type-only entries otherwise emit zero bytes for CommonJS, unlike ESM's export {}.
          return output.format === 'cjs' && chunk.isEntry && !code.trim() ? 'module.exports = {};' : null;
        },
      },
      ...(emptyBuild
        ? [
            {
              name: 'po-empty-extension',
              resolveId: (source: string) => (source === emptyEntry ? emptyEntry : undefined),
              load: (id: string) => (id === emptyEntry ? 'export {};' : undefined),
            },
          ]
        : []),
    ],
    exports:
      mcpOnly || emptyBuild
        ? false
        : {
            customExports: (generated, context) => {
              if (context) publication.redirect(context.pkg);
              const names = Object.keys(entry);
              const name = names[0];
              const combined = {
                ...staticExports(packageDir),
                ...generated,
                ...dialectExports(database),
                ...(names.length === 1 && name !== undefined && name !== 'index'
                  ? { [`./${name}`]: generated['.'] }
                  : {}),
              };
              return stageDirName !== undefined
                ? (rewriteStageExportPaths(combined, `./${stageDirName}/`) as Record<string, unknown>)
                : combined;
            },
          },
    // CommonJS keeps its JavaScript but emits no declarations. Every export map
    // resolves types through .d.mts, and a CJS declaration build would rerun
    // the same whole-program tsgo emit a second time.
    format: {
      esm: {},
      cjs: {
        dts: false,
        ...(options.piCodingAgentInterop && !mcpOnly ? { plugins: [requireEsmInterop()] } : {}),
      },
    },
    // No minify. This is a library build, and a mangled stack trace inside a
    // published extension is far more expensive than the bytes it saves.
    // Native server entries use the .mjs filenames their hosts require.
    platform: 'node',
    deps: { neverBundle: [...SHARED_RUNTIME_MODULES] },
    outExtensions: ({ format }) => ({
      js: format === 'es' ? '.mjs' : '.cjs',
      dts: format === 'es' ? '.d.mts' : '.d.cts',
    }),
    sourcemap: true,
  };

  // Contract bundles are published as a self-contained graph. Normal extension
  // entries remain unbundled for routed runtime resources, while MCP remains
  // isolated from the shared dist directory.
  const syncBuiltManifest = async (packageDir: string): Promise<void> => {
    if (mcpOnly) {
      writeMcpManifest(
        packageDir,
        result.targets.includes('mcp'),
        emptyMcp ? [] : renderMcpWidgets(result.graph, result.packageName, GENERATED_DIR).names,
      );
      return;
    }
    const serverContracts = result.targets.includes('server')
      ? await readServerContracts(packageDir, SERVER_DIST, database, options.packageDir ?? process.cwd())
      : undefined;
    if (!options.check) {
      if (serverContracts !== undefined) {
        await writeServerGraph({
          packageDir,
          packageName: result.packageName,
          entry: SERVER_DIST,
          graph: result.graph,
          serverContracts,
        });
      } else {
        removeServerGraph(packageDir);
      }
    }
    // tsdown generates legacy fields outside customExports. Some presets also override
    // exports entirely. Normalize both before deriving type conditions and provenance.
    const rawManifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const manifest =
      stageDirName === undefined
        ? rawManifest
        : (rewriteStageExportPaths(rawManifest, `./${stageDirName}/`) as Record<string, unknown>);
    writeManifest({
      packageDir,
      manifest,
      graph: result.graph,
      targets: result.targets,
      pluginId: result.pluginId,
      ...(result.targets.includes('web')
        ? { webMetadata: await readWebMetadata(packageDir, result.graph, result.pluginId) }
        : {}),
      ...(result.targets.includes('native')
        ? { nativeMetadata: await readWebMetadata(packageDir, result.graph, result.pluginId, 'native') }
        : {}),
      ...(serverContracts !== undefined ? { serverContracts } : {}),
    });
  };
  // Every config of one package (contracts, node, browser, native) shares one
  // build:done sync that runs only after all of them have built, so the
  // manifest reads finished output and provenance hashes the final manifest.
  // Calls finishing together (esm and cjs) share the in-flight sync, so two
  // never read package.json while the other writes it. In watch mode a later
  // rebuild of any single config re-runs the sync.
  const withSync = <T extends PresetConfig | BrowserPresetConfig | NativePresetConfig>(list: T[]): T[] => {
    const built = new Set<number>();

    let syncing: Promise<void> | undefined;
    return list.map((config, index) => ({
      ...config,
      hooks: {
        'build:done': () => {
          built.add(index);
          if (built.size < list.length) return;
          return (syncing ??= Promise.resolve()
            .then(() => (options.check ? undefined : publication.publish(syncBuiltManifest)))
            .finally(() => {
              syncing = undefined;
            }));
        },
      },
    }));
  };
  const node = (entries: Record<string, string>): PresetConfig => ({
    ...baseNode,
    entry: entries,
    // Public entry facades must remain bundled. Otherwise their relative
    // imports target unbundled implementation chunks, which Vite treats as
    // source files when resolving a workspace package.
    unbundle: false,
  });
  const configs =
    !mcpOnly && API_CONTRACTS_ENTRY in entry && Object.keys(entry).length > 1
      ? [
          // The same modules can emit different exports in these two graphs.
          // Module-ID hashes would let one graph overwrite the other's chunks.
          { ...node({ [API_CONTRACTS_ENTRY]: entry[API_CONTRACTS_ENTRY] }), hash: 'content' as const },
          node(Object.fromEntries(Object.entries(entry).filter(([name]) => name !== API_CONTRACTS_ENTRY))),
        ]
      : [node(entry)];
  // One graph per file: no chunk is shared with the server entry or with another dialect.
  const detached = (name: string, source: string, plugins: RolldownPlugin[] = []): PresetConfig => ({
    ...node({ [`extensions/${name}`]: source }),
    plugins: [...baseNode.plugins, ...plugins],
    // Strip Rolldown source-path comments from the data-only bundle.
    minify: true,
    sourcemap: false,
    format: { esm: {} },
    exports: false,
    dts: false,
  });
  for (const dialect of database?.dialects ?? [])
    configs.push(
      detached(`migrations.${dialect}`, dialectEntry('migrations', dialect), [
        dialectDeclaration('migrations', dialect),
      ]),
      // Owners list the schema helpers as dev dependencies, so they are bundled here and one dialect runs without the
      // other's package installed.
      detached(`models.${dialect}`, dialectEntry('models', dialect), [dialectDeclaration('models', dialect)]),
    );
  const withStage = <T extends BrowserPresetConfig | NativePresetConfig>(config: T): T =>
    stageDirName !== undefined ? { ...config, outDir: stageDirName } : config;
  if (mcpOnly && result.files.has(`${GENERATED_DIR}/mcp-ui.ts`))
    return withSync([...configs, withStage(browserConfig('mcp-ui'))]);
  const frontends: (BrowserPresetConfig | NativePresetConfig)[] = mcpOnly
    ? []
    : [
        ...(result.targets.includes('web') ? [withStage(browserConfig())] : []),
        ...(result.targets.includes('native') ? [withStage(nativeConfig(packageDir))] : []),
      ];
  if (frontends.length > 0) {
    // No node entry: the frontend builds carry the manifest sync on their own.
    return withSync(Object.keys(entry).length > 0 ? [...configs, ...frontends] : frontends);
  }
  const synced = withSync(configs);
  return synced.length === 1 ? synced[0]! : synced;
}
