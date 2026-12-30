import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';

import { cliHost, path } from '../../bin/hostBootstrap';
import { bundleAssetPolicyPlugin } from './bundleAssetPolicy';
import { PLUGIN_ROOTS_FILE } from './webDevRoots';
import {
  BASE_STYLE_ENTRY,
  pluginStyleEntryName,
  writeSyncWebPluginModules,
  writeWebPluginStyleEntries,
} from './webPluginGenerate';
import type { DeclaredWebPlugin } from './webPluginManifest';
import { scanWebPlugins } from './webPluginScan';
import {
  isWebPluginFacade,
  WEB_PLUGIN_FACADE_CHUNK,
  webPluginCssAlias,
  webPluginOverridePlugin,
  webPluginRuntimeAliases,
  webPluginRuntimeFacadePlugin,
} from './webPluginVite';

/** Shared runtime packages every plugin's client code must resolve to the host copies. */
const DEDUPED_RUNTIMES = [
  'react',
  'react-dom',
  '@tanstack/store',
  '@tanstack/react-store',
  '@tanstack/react-router',
  '@agimon-ai/po-core',
  '@agimon-ai/po-web-dashboard',
  '@agimon-ai/po-web-components',
  // The sealed transport is a module singleton whose nonce counters every
  // plugin shares; a second copy would start counting at zero.
  '@agimon-ai/po-web-security',
  // CodeMirror's state and view are singletons in all but name: a document
  // built against one copy is rejected by an editor from the other, and a
  // grammar chunk resolved separately from the editor is exactly how a second
  // copy appears.
  '@codemirror/state',
  '@codemirror/view',
];

export interface BundleCockpitWebOptions {
  hostRoot: string;
  /** Package roots to scan for poWeb manifests, usually the installed composition. */
  pluginRoots: readonly string[];
  /** Output directory; receives web/, plugins/, generated/, and pluginRoots.json. */
  outDir: string;
  onNotice?: (message: string) => void;
}

export interface BundleCockpitWebResult {
  /** The cockpit shell with the host's own plugins; every other plugin ships in pluginsDir. */
  assetsDir: string;
  /** Standalone session plugin composition artifacts. */
  pluginsDir: string;
  pluginIds: string[];
  /** Every declared plugin copy with its slot and the files its slot entry reaches. */
  plugins: WebPluginBuildRecord[];
  /** The shared content-hashed Tailwind stylesheet below pluginsDir, keyed by slot. */
  pluginStyles: Record<string, string>;
  /** The same shared stylesheet, also loaded by mounts without plugins. */
  baseStyle: string;
}

/** One plugin copy in a build: its slot entry and the emitted files that entry can load. */
export interface WebPluginBuildRecord {
  pluginId: string;
  slot: string;
  packageDir: string;
  isHost: boolean;
  /** Descriptions from the same package manifest used to build this plugin copy. */
  brain?: DeclaredWebPlugin['brain'];
  /** The slot entry module below pluginsDir. */
  entry: string;
  /** Every file the entry reaches through imports, plus the shared stylesheet and its assets. */
  files: string[];
  /** The stylesheets of the entry's static import closure, which a mount loads up front. */
  css: string[];
}

interface ManifestChunk {
  file: string;
  imports?: string[];
  dynamicImports?: string[];
  css?: string[];
  assets?: string[];
}

/**
 * The files one manifest entry reaches: `files` follows static and dynamic imports and holds
 * every chunk, asset, and stylesheet on the way; `css` follows static imports only.
 */
export function manifestClosure(
  manifest: Readonly<Record<string, ManifestChunk>>,
  entryKey: string,
): { entry: string; files: string[]; css: string[] } {
  const chunkOf = (key: string): ManifestChunk => {
    const chunk = manifest[key];
    if (chunk === undefined) throw new Error(`The composition manifest has no chunk '${key}'.`);
    return chunk;
  };
  const files = new Set<string>();
  const visited = new Set<string>();
  const walk = (key: string): void => {
    if (visited.has(key)) return;
    visited.add(key);
    const chunk = chunkOf(key);
    files.add(chunk.file);
    for (const file of [...(chunk.css ?? []), ...(chunk.assets ?? [])]) files.add(file);
    for (const next of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) walk(next);
  };
  walk(entryKey);
  const css = new Set<string>();
  const staticVisited = new Set<string>();
  const walkStatic = (key: string): void => {
    if (staticVisited.has(key)) return;
    staticVisited.add(key);
    const chunk = chunkOf(key);
    for (const file of chunk.css ?? []) css.add(file);
    for (const next of chunk.imports ?? []) walkStatic(next);
  };
  walkStatic(entryKey);
  return { entry: chunkOf(entryKey).file, files: [...files], css: [...css] };
}

/** Bundler advice for the people who write these packages. The person running sync cannot act on it. */
const AUTHOR_ONLY_WARNINGS: ReadonlySet<string> = new Set(['MODULE_LEVEL_DIRECTIVE']);
const onwarn = (warning: { code?: string }, report: (warning: never) => void): void => {
  if (!AUTHOR_ONLY_WARNINGS.has(warning.code ?? '')) report(warning as never);
};

/**
 * Builds the cockpit SPA against the installed plugin set.
 *
 * This is what `po sync` calls: manifests come from the given package
 * roots (no hardcoded plugin dependencies anywhere), the generated entry
 * modules are aliased over the committed builtin registry, and Vite compiles
 * the host shell and, separately, each plugin's shipped web source into one
 * ES-module composition with an entry per slot, so each plugin and its assets ship once.
 * The roots file beside
 * the bundle lets the dev server serve the same composition with hot reload.
 */
export async function bundleCockpitWeb(options: BundleCockpitWebOptions): Promise<BundleCockpitWebResult> {
  const files = cliHost.files();
  const notice = options.onNotice ?? ((): void => {});
  const hostRoot = options.hostRoot;
  const plugins = await scanWebPlugins(hostRoot, options.pluginRoots, notice);
  notice(
    `bundling the cockpit with ${String(plugins.length)} web plugin(s): ${plugins.map((p) => p.pluginId).join(', ')}`,
  );

  const generatedDir = path.join(options.outDir, 'generated');
  const assetsDir = path.join(options.outDir, 'web');
  const pluginsDir = path.join(options.outDir, 'plugins');
  const generated = await writeSyncWebPluginModules(plugins, generatedDir, hostRoot);
  const roots = [...new Set(options.pluginRoots.map((root) => path.resolve(root)))];
  getOrThrow(
    await files.writeFile(
      path.join(options.outDir, PLUGIN_ROOTS_FILE),
      `${JSON.stringify(roots, null, 2)}\n`,
      BACKGROUND_CONTEXT,
    ),
  );

  // Vite and its plugins are regular dependencies so this works from an
  // installed package, not only the workspace.
  const { build } = await import('vite');
  const { default: react } = await import('@vitejs/plugin-react');
  const { default: tailwindcss } = await import('@tailwindcss/vite');

  const clientRoot = path.join(hostRoot, 'src', 'web');

  // The shell carries only the host's own plugins; the rest load from the composition below.
  await build({
    configFile: false,
    envDir: false,
    logLevel: 'warn',
    root: clientRoot,
    plugins: [webPluginOverridePlugin(clientRoot, generated.shell), react(), tailwindcss(), bundleAssetPolicyPlugin()],
    resolve: {
      dedupe: [...DEDUPED_RUNTIMES],
      alias: [...webPluginRuntimeAliases(clientRoot), webPluginCssAlias(generated.shell)],
    },
    build: {
      outDir: assetsDir,
      emptyOutDir: true,
      sourcemap: false,
      chunkSizeWarningLimit: Infinity,
      rollupOptions: { onwarn },
    },
  });

  // One ES-module composition: an entry per slot exporting its webPlugin, shared chunks
  // between them, and the shared runtime modules read from the page through facades.
  await build({
    configFile: false,
    envDir: false,
    logLevel: 'warn',
    base: './',
    // Deduped runtimes resolve from the build root; the host's copy is the one the page runtime holds,
    // and the one the facades read their export names from. The working directory may not have one.
    root: hostRoot,
    plugins: [webPluginRuntimeFacadePlugin(hostRoot), react(), tailwindcss()],
    resolve: {
      dedupe: [...DEDUPED_RUNTIMES],
      alias: [webPluginCssAlias(generated)],
    },
    build: {
      cssCodeSplit: true,
      modulePreload: false,
      outDir: pluginsDir,
      emptyOutDir: true,
      sourcemap: false,
      assetsInlineLimit: 0,
      manifest: 'manifest.json',
      chunkSizeWarningLimit: Infinity,
      rollupOptions: {
        onwarn,
        input: generated.slotEntryPaths,
        // Each slot entry is loaded for its webPlugin export, so it must keep it.
        preserveEntrySignatures: 'exports-only',
        output: {
          format: 'es',
          entryFileNames: 'slots/[name]-[hash].js',
          chunkFileNames: 'chunks/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
          manualChunks: (id) => (isWebPluginFacade(id) ? WEB_PLUGIN_FACADE_CHUNK : undefined),
        },
      },
    },
  });
  const manifest = JSON.parse(
    getOrThrow(await files.readTextFile(path.join(pluginsDir, 'manifest.json'), BACKGROUND_CONTEXT)),
  ) as Record<string, ManifestChunk>;
  // Manifest keys are the entry sources relative to the build root.
  const manifestRoot = getOrThrow(await files.canonicalPath(hostRoot, BACKGROUND_CONTEXT));
  const closures = new Map(
    await Promise.all(
      plugins.map(async (plugin) => {
        const entryPath = getOrThrow(
          await files.canonicalPath(generated.slotEntryPaths[plugin.slot], BACKGROUND_CONTEXT),
        );
        return [
          plugin.slot,
          manifestClosure(manifest, path.relative(manifestRoot, entryPath).split(path.sep).join('/')),
        ] as const;
      }),
    ),
  );

  // One content-hashed Tailwind stylesheet for the shell, fallback template, and all plugins.
  const styles = await writeWebPluginStyleEntries(plugins, generatedDir, hostRoot);
  const stylesRoot = path.dirname(styles.baseEntryPath);
  await build({
    configFile: false,
    envDir: false,
    logLevel: 'warn',
    root: stylesRoot,
    base: './',
    plugins: [tailwindcss()],
    resolve: {
      alias: [{ find: /^\.\/webPluginSources\.generated\.css$/, replacement: styles.baseSourcesPath }],
    },
    build: {
      cssCodeSplit: true,
      outDir: pluginsDir,
      emptyOutDir: false,
      sourcemap: false,
      assetsInlineLimit: 0,
      manifest: 'styles.manifest.json',
      rollupOptions: {
        input: Object.fromEntries([
          [BASE_STYLE_ENTRY, styles.baseEntryPath],
          ...[...styles.pluginEntryPaths].map(([slot, entry]) => [pluginStyleEntryName(slot), entry]),
        ]),
        output: { assetFileNames: 'assets/[name]-[hash][extname]' },
      },
    },
  });
  const styleManifest = JSON.parse(
    getOrThrow(await files.readTextFile(path.join(pluginsDir, 'styles.manifest.json'), BACKGROUND_CONTEXT)),
  ) as Record<string, { file?: string; css?: string[]; assets?: string[] }>;
  getOrThrow(await files.remove(path.join(pluginsDir, 'styles.manifest.json'), undefined, BACKGROUND_CONTEXT));
  const emitted = (entry: string): { file: string; assets: string[] } => {
    const record = styleManifest[path.relative(stylesRoot, entry).split(path.sep).join('/')];
    const file = record?.file?.endsWith('.css') ? record.file : record?.css?.[0];
    if (file === undefined) throw new Error(`The stylesheet entry '${entry}' emitted no CSS file.`);
    return { file, assets: record?.assets ?? [] };
  };
  const base = emitted(styles.baseEntryPath);
  const slotStyles = new Map(
    plugins.map((plugin) => {
      const entry = styles.pluginEntryPaths.get(plugin.slot);
      return [plugin.slot, entry === undefined ? base : emitted(entry)];
    }),
  );
  const pluginStyles = Object.fromEntries([...slotStyles].map(([slot, style]) => [slot, style.file]));
  getOrThrow(
    await files.writeFile(
      path.join(pluginsDir, 'index.html'),
      '<!doctype html>\n<title>Po plugin composition</title>\n',
      BACKGROUND_CONTEXT,
    ),
  );

  return {
    assetsDir,
    pluginsDir,
    pluginIds: plugins.map((plugin) => plugin.pluginId),
    plugins: plugins.map((plugin) => {
      const closure = closures.get(plugin.slot);
      const style = slotStyles.get(plugin.slot);
      if (closure === undefined || style === undefined) throw new Error(`The slot '${plugin.slot}' emitted no entry.`);
      return {
        pluginId: plugin.pluginId,
        slot: plugin.slot,
        packageDir: plugin.packageDir,
        isHost: plugin.isHost,
        ...(plugin.brain === undefined ? {} : { brain: plugin.brain }),
        entry: closure.entry,
        // The shared stylesheet and its fonts must be verified for every slot.
        files: [...new Set([...closure.files, style.file, ...style.assets])],
        css: closure.css,
      };
    }),
    pluginStyles,
    baseStyle: base.file,
  };
}
