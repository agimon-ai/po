import { NATIVE_HOST_MODULE_IDS, parseNativeHostApiRange } from '@agimon-ai/po-core/native';
import { BACKGROUND_CONTEXT, type FileSystem, getOrThrow } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { NATIVE_COMPOSITION_MAX_BYTES } from '@agimon-ai/po-web-security';
import type { PluginContext } from 'rolldown';

import { cliHost, type GlobalNativeBuild, path } from '../../bin/hostBootstrap';
import { snapshotFiles } from '../server/packageUrl';
import {
  BUILD_RECORD,
  buildKeyDirectory,
  mountWebPluginIds,
  mountWebPluginSlots,
  readBuildJson,
  singleFlightBuild,
} from '../web';
import type { DeclaredWebPlugin } from '../web/webPluginManifest';
import { scanWebPlugins } from '../web/webPluginScan';

/**
 * The global native build: each package's `poNative` client bundled into its own CommonJS module
 * the po-native shell verifies and evaluates against its own host modules, one plugin at a time.
 *
 * It shares the web build's temporary directory, rename and `build.json` handling, and
 * runs rolldown in process: the input is already built per package, so each bundle only joins
 * that package's files and checks that every bare import is one the shell provides.
 */

/** Bumped when build output or package-copy admission changes, so an old record is never reused. */
const GLOBAL_NATIVE_BUILD_FORMAT = 'global-native-9';
const PLUGINS_DIRECTORY = 'plugins';
const UI_MODULE = '@agimon-ai/po-native-components';
const HOST_MODULES: ReadonlySet<string> = new Set(NATIVE_HOST_MODULE_IDS);

/** One build's record: every plugin copy's module and package, for resolving the copies a mount runs. */
export interface GlobalNativeBuildRecord extends GlobalNativeBuild {
  /** Each built copy's module path below `pluginsDirectory`, keyed by slot. A copy that failed to build is absent. */
  pluginEntries: Readonly<Record<string, string>>;
  /** Every declared copy in build order. */
  plugins: { pluginId: string; slot: string; packageDir: string; isHost: boolean }[];
}

export interface GlobalNativeBuildInput {
  /** Po's global home; builds land in `<home>/build/native/<key>/`. */
  poHome: string;
  files?: FileSystem;
  /** The union of every scope's package roots; roots without a poNative block are ignored. */
  pluginRoots: readonly string[];
  onNotice?: (message: string) => void;
}

export type GlobalNativeBuildResult =
  | { status: 'built' | 'cached'; build: GlobalNativeBuildRecord }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string };

type ResolvedGlobalNativeBuild =
  | {
      status: 'resolved';
      plugins: DeclaredWebPlugin[];
      key: string;
      uiEntry: string;
      buildsRoot: string;
      directory: string;
    }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string };

/** Native keys use package-relative paths and bytes, never installation paths or mtimes. */
async function nativeBuildKey(
  plugins: readonly DeclaredWebPlugin[],
  files: FileSystem = cliHost.files(),
): Promise<string> {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [
    encoder.encode(GLOBAL_NATIVE_BUILD_FORMAT),
    encoder.encode(JSON.stringify(NATIVE_HOST_MODULE_IDS)),
  ];
  // Keep build order: a relocated build matches its recorded copies to the current ones by position.
  for (const plugin of plugins) {
    chunks.push(
      encoder.encode(
        JSON.stringify([
          plugin.pluginId,
          plugin.packageName,
          plugin.client.entry,
          plugin.isHost,
          plugin.hostApiRange ?? null,
        ]),
      ),
      encoder.encode('\0'),
    );
    for (const file of await snapshotFiles(
      plugin.packageDir,
      path.join(plugin.packageDir, plugin.client.entry),
      files,
    )) {
      chunks.push(
        encoder.encode(file),
        encoder.encode('\0'),
        getOrThrow(await files.readBinaryFile(path.join(plugin.packageDir, file), BACKGROUND_CONTEXT)),
        encoder.encode('\0'),
      );
    }
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', combined));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}

/** The build key for these plugin roots and where its build lives, without building anything. */
async function resolveGlobalNativeBuild(input: GlobalNativeBuildInput): Promise<ResolvedGlobalNativeBuild> {
  const pluginRoots = [...new Set(input.pluginRoots.map((root) => path.resolve(root)))].sort();
  const parent = new URL(import.meta.url);
  const resolve = (specifier: string): string => cliHost.moduleLoader.resolve(specifier, parent);
  let plugins: DeclaredWebPlugin[];
  let key: string;
  try {
    plugins = await scanWebPlugins(undefined, pluginRoots, input.onNotice ?? ((): void => {}), 'poNative');
    if (plugins.length === 0)
      return { status: 'skipped', reason: 'no package declares a native plugin; no native composition is published' };
    const uiPackages = [UI_MODULE, '@agimon-ai/po-web-components'].map((name) => {
      const packageDir = path.dirname(resolve(`${name}/package.json`));
      return {
        pluginId: name,
        slot: name,
        registrationOrder: 0,
        packageDir,
        packageName: name,
        isHost: false,
        client: { entry: path.relative(packageDir, resolve(name)) },
        scopes: [],
      } satisfies DeclaredWebPlugin;
    });
    key = await nativeBuildKey([...plugins, ...uiPackages], input.files);
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
  const buildsRoot = path.join(input.poHome, 'build', 'native');
  return {
    status: 'resolved',
    plugins,
    key,
    buildsRoot,
    directory: path.join(buildsRoot, key),
    uiEntry: resolve(UI_MODULE),
  };
}

const recordPlugins = (plugins: readonly DeclaredWebPlugin[]): GlobalNativeBuildRecord['plugins'] =>
  plugins.map(({ pluginId, slot, packageDir, isHost }) => ({ pluginId, slot, packageDir, isHost }));

async function readBuildRecord(directory: string, files?: FileSystem): Promise<GlobalNativeBuildRecord | undefined> {
  const record = await readBuildJson<
    Omit<GlobalNativeBuildRecord, 'pluginsDirectory' | 'plugins'> & {
      plugins: (Omit<GlobalNativeBuildRecord['plugins'][number], 'slot'> & { slot?: string })[];
    }
  >(directory, files);
  if (record === undefined) return undefined;
  return {
    ...record,
    // Builds before global-native-9 hold one module per plugin id. They keep serving until sync replaces them.
    plugins: record.plugins.map((plugin) => ({ ...plugin, slot: plugin.slot ?? plugin.pluginId })),
    pluginsDirectory: path.join(directory, PLUGINS_DIRECTORY),
  };
}

/** The complete global native build of one key, or undefined when it is not there. Never builds. */
export async function readGlobalNativeBuildRecord(
  poHome: string,
  key: string,
  files?: FileSystem,
): Promise<GlobalNativeBuildRecord | undefined> {
  return readBuildRecord(path.join(poHome, 'build', 'native', key), files);
}

const isBareSpecifier = (source: string): boolean =>
  !source.startsWith('.') && !source.startsWith('\0') && !path.isAbsolute(source);

/** A module file name: a hash of the plugin id or slot it is named after, so any name is a safe top-level asset path. */
const pluginModuleFile = (name: string): string => `${sha256(name).slice(0, 32)}.js`;

/** Checks the tree-shaken ESM imports before the CommonJS body can run, including on older shells. */
function nativeImportGuard(program: ReturnType<PluginContext['parse']>): string {
  const requirements = new Map<string, Set<string>>();
  const namespaces = new Map<string, string>();
  const requireExport = (module: string, name?: string) => {
    const names = requirements.get(module) ?? new Set<string>();
    if (name !== undefined) names.add(name);
    requirements.set(module, names);
  };
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') {
      const module = statement.source.value;
      requireExport(module);
      for (const specifier of statement.specifiers) {
        if (specifier.type === 'ImportNamespaceSpecifier') namespaces.set(specifier.local.name, module);
        else
          requireExport(
            module,
            specifier.type === 'ImportDefaultSpecifier'
              ? 'default'
              : specifier.imported.type === 'Identifier'
                ? specifier.imported.name
                : specifier.imported.value,
          );
      }
    } else if (statement.type === 'ExportNamedDeclaration' && statement.source !== null) {
      for (const specifier of statement.specifiers)
        requireExport(
          statement.source.value,
          specifier.local.type === 'Identifier' ? specifier.local.name : specifier.local.value,
        );
    } else if (statement.type === 'ExportAllDeclaration') {
      throw new Error('Native modules must name their external re-exports.');
    }
  }
  const visit = (value: unknown, parent?: Record<string, unknown>, key?: string): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, parent, key);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    const node = value as Record<string, unknown>;
    if (node.type === 'ImportExpression')
      throw new Error('Native external dynamic imports are unsupported; use named ESM imports.');
    if (
      node.type === 'CallExpression' &&
      /^(?:__)?require(?:\$\d+)?$/u.test(String((node.callee as { name?: string })?.name))
    ) {
      throw new Error('Native external CommonJS require is unsupported; use named ESM imports.');
    }
    if (node.type === 'Identifier' && namespaces.has(String(node.name))) {
      const module = namespaces.get(String(node.name))!;
      if (
        parent?.type === 'ImportNamespaceSpecifier' ||
        (key === 'property' && parent?.computed === false) ||
        (key === 'key' && parent?.computed === false)
      )
        return;
      if (parent?.type !== 'MemberExpression' || key !== 'object') {
        throw new Error(`Native namespace '${String(node.name)}' must use static member access.`);
      }
      const property = parent.property as { type: string; name?: string; value?: unknown };
      const name = parent.computed === false ? property.name : property.type === 'Literal' ? property.value : undefined;
      if (typeof name !== 'string')
        throw new Error(`Native namespace '${String(node.name)}' has dynamic member access.`);
      requireExport(module, name);
    }
    for (const [childKey, child] of Object.entries(node))
      if (childKey !== 'start' && childKey !== 'end') visit(child, node, childKey);
  };
  visit(program);
  const entries = [...requirements].map(([module, names]) => [module, [...names].sort()]);
  return `;(function(requirements) {
  function fail(id, name) {
    var error = new Error('Update Po: missing ' + id + (name === null ? '' : '.' + name));
    error.name = 'PoIncompatible';
    error.code = 'PO_INCOMPATIBLE';
    error.module = id;
    error.export = name;
    throw error;
  }
  for (var i = 0; i < requirements.length; i++) {
    var id = requirements[i][0], names = requirements[i][1], value;
    try { value = require(id); } catch (cause) { fail(id, null); }
    for (var j = 0; j < names.length; j++) {
      var name = names[j];
      if (value == null || (name === 'default' ? value.__esModule && value.default === undefined : value[name] === undefined)) fail(id, name);
    }
  }
})(${JSON.stringify(entries)});\n`;
}

/**
 * Emits a self-contained host API SemVer range check ahead of `nativeImportGuard` and the module body.
 * Backwards-compatible with older shipped apps where `NATIVE_HOST_API_VERSION` is absent (treated as 1.0.0).
 */
function nativeHostApiGuard(hostApiRange: string): string {
  const parsed = parseNativeHostApiRange(hostApiRange);
  const min = [parsed.min.major, parsed.min.minor, parsed.min.patch];
  const max = parsed.max === undefined ? null : [parsed.max.major, parsed.max.minor, parsed.max.patch];
  return `;(function(range, min, max) {
  function cmp(a, b) {
    return a[0] !== b[0] ? a[0] - b[0] : a[1] !== b[1] ? a[1] - b[1] : a[2] - b[2];
  }
  function fail(reason, hostVersion) {
    var message = reason === 'plugin-too-old'
      ? 'Update plugin: requires native host API ' + range + ' (app is ' + hostVersion + ')'
      : 'Update Po: requires native host API ' + range + (hostVersion ? ' (app is ' + hostVersion + ')' : '');
    var error = new Error(message);
    error.name = 'PoIncompatible';
    error.code = 'PO_INCOMPATIBLE';
    error.module = '@agimon-ai/po-core/native';
    error.export = 'NATIVE_HOST_API_VERSION';
    error.reason = reason;
    error.requiredRange = range;
    if (hostVersion !== undefined) error.hostVersion = hostVersion;
    throw error;
  }
  var mod;
  try { mod = require('@agimon-ai/po-core/native'); } catch (cause) { fail('app-too-old', undefined); }
  var raw = mod && typeof mod.NATIVE_HOST_API_VERSION === 'string' ? mod.NATIVE_HOST_API_VERSION : undefined;
  if (raw === undefined) {
    var baseline = [1, 0, 0];
    if (cmp(baseline, min) < 0) fail('app-too-old', undefined);
    if (max !== null && cmp(baseline, max) >= 0) fail('plugin-too-old', undefined);
    return;
  }
  var match = /^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$/.exec(raw);
  if (!match) fail('app-too-old', raw);
  var host = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (cmp(host, min) < 0) fail('app-too-old', raw);
  if (max !== null && cmp(host, max) >= 0) fail('plugin-too-old', raw);
})(${JSON.stringify(parsed.raw)}, ${JSON.stringify(min)}, ${JSON.stringify(max)});\n`;
}

/** Bundles a native module. Only the shared UI module may bundle ordinary JS dependencies. */
async function bundleNativeModule(
  entry: string,
  ui: boolean,
  onNotice: (message: string) => void,
  files: FileSystem,
  hostApiRange?: string,
): Promise<string> {
  // Loaded here so status and cache readers never start rolldown's native thread pool.
  const { rolldown } = await import('rolldown');
  let guard = '';
  const bundle = await rolldown({
    input: getOrThrow(await files.canonicalPath(entry, BACKGROUND_CONTEXT)),
    cwd: path.dirname(entry),
    platform: 'neutral',
    external: (id) => HOST_MODULES.has(id) && !(ui && id === UI_MODULE),
    onLog: (level, log) => {
      if (level === 'warn') onNotice(log.message);
    },
    plugins: [
      {
        name: 'po-native-host-modules',
        resolveId(source, importer) {
          if (importer === undefined || !isBareSpecifier(source) || ui) return null;
          if (HOST_MODULES.has(source)) return { id: source, external: true };
          this.error(
            `'${source}' imported by ${importer} is not a native host module; a native plugin may import only: ${NATIVE_HOST_MODULE_IDS.join(', ')}.`,
          );
        },
        renderChunk(code, _chunk, options) {
          if (options.format === 'es') guard = nativeImportGuard(this.parse(code));
          return null;
        },
      },
    ],
  });
  try {
    const esm = await bundle.generate({ format: 'es', codeSplitting: false, exports: 'named' });
    const [entryChunk] = esm.output;
    if (esm.output.length !== 1 || entryChunk.type !== 'chunk') throw new Error('A native module must be one JS file.');
    // .mjs inputs force Node default-import semantics. Our require map instead supplies Metro modules.
    const commonjs = await rolldown({
      input: '\0po-native-module.js',
      platform: 'neutral',
      external: (id) => HOST_MODULES.has(id),
      plugins: [
        {
          name: 'po-native-commonjs',
          resolveId: (id) => (id === '\0po-native-module.js' ? id : null),
          load: (id) => (id === '\0po-native-module.js' ? entryChunk.code : null),
        },
      ],
    });
    let code: string;
    try {
      const { output } = await commonjs.generate({ format: 'cjs', codeSplitting: false, exports: 'named' });
      const [chunk] = output;
      if (output.length !== 1 || chunk.type !== 'chunk') throw new Error('A native module must be one JS file.');
      code = chunk.code;
      // Hermes dynamic Function shares the for-of binding in Rolldown's __copyProps.
      // Capture each key separately or every namespace getter reads the last host export.
      // Only patch the generated CJS runtime, never plugin code or already signed bytes.
      const getter = 'get: desc && desc.get && !desc.configurable ? desc.get : () => from[key]';
      if (chunk.modules['\0rolldown/runtime.js']?.code?.includes(getter)) {
        code = code.replace(
          getter,
          'get: desc && desc.get && !desc.configurable ? desc.get : ((k) => () => from[k])(key)',
        );
      }
    } finally {
      await commonjs.close();
    }
    const source = (hostApiRange === undefined ? '' : nativeHostApiGuard(hostApiRange)) + guard + code;
    const bytes = new TextEncoder().encode(source).byteLength;
    if (bytes > NATIVE_COMPOSITION_MAX_BYTES)
      throw new Error(
        `The native plugin is ${String(bytes)} bytes, over the ${String(NATIVE_COMPOSITION_MAX_BYTES)} byte limit.`,
      );
    return source;
  } finally {
    await bundle.close();
  }
}

/**
 * Bundles each plugin copy into `<outDir>/plugins/<hash>.js` and returns `slot -> module file`. Copies of one
 * plugin with identical bytes share a file. A copy that fails to bundle is named in a notice and left out; the
 * build fails only when none bundles.
 */
async function bundleNativePlugins(
  plugins: readonly DeclaredWebPlugin[],
  outDir: string,
  onNotice: (message: string) => void,
  files: FileSystem,
): Promise<Record<string, string>> {
  const pluginsDirectory = path.join(outDir, PLUGINS_DIRECTORY);
  getOrThrow(await files.createDir(pluginsDirectory, { recursive: true }, BACKGROUND_CONTEXT));
  const entries: Record<string, string> = {};
  const failures: string[] = [];
  /** Plugin id -> module hash -> file. */
  const written = new Map<string, Map<string, string>>();
  for (const plugin of plugins) {
    try {
      const source = await bundleNativeModule(
        path.join(plugin.packageDir, plugin.client.entry),
        false,
        onNotice,
        files,
        plugin.hostApiRange,
      );
      const modules = written.get(plugin.pluginId) ?? new Map<string, string>();
      const digest = sha256(source);
      let file = modules.get(digest);
      if (file === undefined) {
        // A phone keeps a plugin running while its new module loads only if the path stays the same. A slot changes with
        // the install path, so the first module is named by plugin id and only further versions by slot.
        file = pluginModuleFile(modules.size === 0 ? plugin.pluginId : plugin.slot);
        getOrThrow(await files.writeFile(path.join(pluginsDirectory, file), source, BACKGROUND_CONTEXT));
        written.set(plugin.pluginId, modules.set(digest, file));
      }
      entries[plugin.slot] = file;
    } catch (error) {
      const message = `native plugin '${plugin.pluginId}' from ${plugin.packageDir} could not be built: ${error instanceof Error ? error.message : String(error)}`;
      failures.push(message);
      onNotice(message);
    }
  }
  if (Object.keys(entries).length === 0) throw new Error(failures.join('\n'));
  return entries;
}

/** Whether the global native build for these plugin roots exists, for a check that must not build. */
export async function readGlobalNativeBuildStatus(
  input: GlobalNativeBuildInput,
): Promise<
  | { status: 'current' | 'missing'; key: string }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string }
> {
  const resolved = await resolveGlobalNativeBuild(input);
  if (resolved.status !== 'resolved') return resolved;
  return {
    status: (await readBuildRecord(resolved.directory, input.files)) === undefined ? 'missing' : 'current',
    key: resolved.key,
  };
}

/**
 * Ensures the one global native build for the given plugin roots exists and returns it.
 *
 * The output is `<home>/build/native/<key>/plugins/<hash>.js`, one module per distinct plugin copy, built in a
 * temporary directory and renamed into place; an existing key builds nothing.
 */
export async function ensureGlobalNativeBuild(input: GlobalNativeBuildInput): Promise<GlobalNativeBuildResult> {
  const notice = input.onNotice ?? ((): void => {});
  const files = input.files ?? cliHost.files();
  const resolved = await resolveGlobalNativeBuild(input);
  if (resolved.status !== 'resolved') return resolved;
  const { plugins, key, buildsRoot, directory, uiEntry } = resolved;
  const existing = await readBuildRecord(directory, input.files);
  if (existing !== undefined) {
    const currentPlugins = recordPlugins(plugins);
    if (JSON.stringify(existing.plugins) !== JSON.stringify(currentPlugins)) {
      // Package roots and the slots named after them are location-specific metadata, not part of the bundled bytes.
      // The key covers every copy in order, so each current copy is the recorded one at its position.
      existing.pluginEntries = Object.fromEntries(
        currentPlugins.flatMap(({ slot }, index) => {
          const entry = existing.pluginEntries[existing.plugins[index].slot];
          return entry === undefined ? [] : [[slot, entry]];
        }),
      );
      existing.plugins = currentPlugins;
      const { pluginsDirectory: _pluginsDirectory, ...record } = existing;
      const temporary = path.join(directory, `.${BUILD_RECORD}.${globalThis.crypto.randomUUID()}`);
      try {
        getOrThrow(await files.writeFile(temporary, JSON.stringify(record), BACKGROUND_CONTEXT));
        getOrThrow(await files.renameFile(temporary, path.join(directory, BUILD_RECORD), BACKGROUND_CONTEXT));
      } finally {
        getOrThrow(await files.remove(temporary, { force: true }, BACKGROUND_CONTEXT));
      }
    }
    return { status: 'cached', build: existing };
  }
  return singleFlightBuild(key, async (): Promise<GlobalNativeBuildResult> => {
    try {
      await buildKeyDirectory(
        buildsRoot,
        key,
        directory,
        async (temporary) => {
          const pluginEntries = await bundleNativePlugins(plugins, temporary, notice, files);
          const uiFile = 'ui.js';
          const uiSource = await bundleNativeModule(uiEntry, true, notice, files);
          getOrThrow(
            await files.writeFile(path.join(temporary, PLUGINS_DIRECTORY, uiFile), uiSource, BACKGROUND_CONTEXT),
          );
          notice(`native UI module: ${String(new TextEncoder().encode(uiSource).byteLength)} bytes`);
          return {
            key,
            pluginEntries,
            uiEntry: uiFile,
            plugins: recordPlugins(plugins),
          };
        },
        files,
      );
      const build = await readBuildRecord(directory, input.files);
      if (build === undefined) throw new Error(`The native build '${key}' was not recorded.`);
      return { status: 'built', build };
    } catch (error) {
      return { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
  });
}

/**
 * The build as one mount runs it: the plugin ids of the mount's own package roots, and `pluginEntries` by plugin id
 * naming the module built from the mount's own copy.
 */
export function mountNativeBuild(
  build: GlobalNativeBuildRecord,
  packageRoots: readonly string[],
): { build: GlobalNativeBuild; pluginIds: string[] } {
  const pluginIds = mountWebPluginIds(build, packageRoots);
  const slots = mountWebPluginSlots(build, packageRoots);
  const pluginEntries = Object.fromEntries(
    pluginIds.flatMap((pluginId, index) => {
      const entry = build.pluginEntries[slots[index]];
      return entry === undefined ? [] : [[pluginId, entry]];
    }),
  );
  return { build: { ...build, pluginEntries }, pluginIds };
}
