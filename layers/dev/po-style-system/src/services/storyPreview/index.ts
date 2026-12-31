import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  withAbortSignal,
  writeFileAtomic,
  type FileError,
  type FileSystem,
  type Result,
} from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type {
  PO_HOST_RUNTIME_CONTRACT,
  PoHostProcessService,
  PoModuleLoaderService,
} from '@agimon-ai/po-core/serverPlugin';
import {
  createBundlerChildLauncher,
  StoriesIndexService,
  withRenderSlot,
  type BundlerChildLauncher,
  type DesignSystemConfig,
  type StyleSystemDirEntry,
  type StyleSystemFileStats,
  type StyleSystemFileSystemService,
  type StyleSystemHost,
  type StyleSystemOsService,
  type StyleSystemPathService,
} from '@agimon-ai/po-style-system-tooling';
import { builtinTheme, themeCssVariables, type ThemeConfig } from '@agimon-ai/po-theme';
import { Cause, Effect, Exit, Schema, type Context } from 'effect';

import type { StoryPreviewMetadataRequest, StoryPreviewMetadataView } from '../../types/previewApi';
import type { StyleSystemPath } from '../stylePath';
import {
  createReadOnlyStyleSystemHost,
  isNativeStory,
  nativeStoryProject,
  type StyleSystemCatalogService,
} from '../styleSystemCatalog';
import { extractStoryExports } from './exports';
export { extractStoryExports } from './exports';
import type {
  StoryPreviewFiles,
  StoryPreviewBuildInput,
  StoryPreviewBuildResult,
  StoryPreviewExportImageOptions,
  StoryPreviewImageResult,
  StoryPreviewServiceDependencies,
} from './type';

type PoHostRuntimeService = Context.Service.Shape<typeof PO_HOST_RUNTIME_CONTRACT>;
const STORY_FILE_PATTERN = /\.stories\.(?:js|jsx|ts|tsx)$/u;
const STORY_EXPORT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 1600;
const CLEANUP_CONCURRENCY = 4;
interface OwnedArtifact {
  directory: string;
}

function isContained(root: string, candidate: string, path: StyleSystemPath): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function exists(filePath: string, fs: StoryPreviewFiles): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function relativeWorkspacePath(root: string, candidate: string, path: StyleSystemPath): string {
  const relative = path.relative(root, candidate).split(path.sep).join('/');
  return relative === '' ? '.' : relative;
}

/**
 * Stories often pin a theme inline (applyTheme or a themeStyle prop writes every --po-* token and
 * data-theme on a wrapper). An explicit preview theme must still win, so the rule also targets those
 * wrappers and marks every declaration !important, which outranks non-important inline styles.
 */
const REQUESTED_THEME_SELECTOR = ':root:root, [data-theme], [style*="--po-bg"]';

/** The requested theme as a stylesheet that overrides stylesheet defaults and inline story themes. */
export function requestedThemeCss(theme: ThemeConfig): string {
  const declarations = Object.entries(themeCssVariables(theme)).map(
    ([name, value]) => `  ${name}: ${value} !important;`,
  );
  return `${REQUESTED_THEME_SELECTOR} {\n  color-scheme: ${theme.scheme} !important;\n${declarations.join('\n')}\n}\n`;
}

interface ThemedConfig {
  config: DesignSystemConfig;
  darkMode: boolean;
  cleanup(): Promise<void>;
}

/**
 * Renders under a shipped Po theme by appending its tokens as one more stylesheet,
 * so the static HTML preview and the PNG renderer pick it up the same way.
 */
async function themedConfig(
  appPath: string,
  config: DesignSystemConfig,
  name: string | undefined,
  fs: StoryPreviewFiles,
  path: StyleSystemPath,
  defaultColorScheme?: 'light' | 'dark',
): Promise<ThemedConfig> {
  // No theme named: the project's pinned colorScheme wins, then the scheme the person sees. No Po CSS is added.
  if (name === undefined) {
    const darkMode = config.colorScheme === 'dark' || (config.colorScheme !== 'light' && defaultColorScheme === 'dark');
    return { config, darkMode, cleanup: async () => {} };
  }
  if (name === '') return { config, darkMode: false, cleanup: async () => {} };
  const theme = builtinTheme(name);
  if (theme === undefined) throw new Error(`Unknown theme "${name}".`);
  // An empty cssFiles makes style-system infer the app stylesheet; appending ours would suppress that.
  if (config.cssFiles === undefined || config.cssFiles.length === 0) {
    throw new Error('Theme rendering needs cssFiles in the project style-system.config.yaml.');
  }
  const directory = path.join(appPath, '.tmp');
  await fs.mkdir(directory, { recursive: true });
  const cssPath = path.join(directory, `po-theme-${crypto.randomUUID()}.css`);
  await fs.writeFile(cssPath, requestedThemeCss(theme), 'utf8');
  return {
    config: { ...config, cssFiles: [...config.cssFiles, cssPath] },
    darkMode: theme.scheme === 'dark',
    cleanup: () => fs.rm(cssPath, { force: true }),
  };
}

function pngCrc(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngDimensions(image: Uint8Array): { width: number; height: number } {
  if (image.length < PNG_SIGNATURE.length || PNG_SIGNATURE.some((byte, i) => byte !== image[i])) {
    throw new Error('Style-system returned an invalid PNG image');
  }
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  let offset = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  let chunks = 0;
  let hasImageData = false;
  let hasEnd = false;
  while (offset < image.length) {
    if (image.length - offset < 12) throw new Error('Style-system returned an invalid PNG image');
    const length = view.getUint32(offset);
    const end = offset + 12 + length;
    if (end > image.length) throw new Error('Style-system returned an invalid PNG image');
    const type = String.fromCharCode(...image.subarray(offset + 4, offset + 8));
    if (!/^[A-Za-z]{4}$/u.test(type)) throw new Error('Style-system returned an invalid PNG image');
    if (view.getUint32(end - 4) !== pngCrc(image.subarray(offset + 4, end - 4))) {
      throw new Error('Style-system returned an invalid PNG image');
    }
    if (chunks === 0) {
      if (type !== 'IHDR' || length !== 13) throw new Error('Style-system returned an invalid PNG image');
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
    } else if (type === 'IHDR') throw new Error('Style-system returned an invalid PNG image');
    if (type === 'IDAT') hasImageData = true;
    if (type === 'IEND') {
      if (length !== 0 || end !== image.length) throw new Error('Style-system returned an invalid PNG image');
      hasEnd = true;
    }
    chunks += 1;
    offset = end;
  }
  if (!hasImageData || !hasEnd) throw new Error('Style-system returned an invalid PNG image');
  if (width === 0 || height === 0 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new Error('Style-system returned PNG dimensions outside the supported range');
  }
  return { width, height };
}

/** Explicit platform adapter for session preview source, images and generated HTML. */
export function createStoryPreviewFiles(
  fs: FileSystem,
  path: StyleSystemPath,
  signal?: AbortSignal,
): StoryPreviewFiles {
  const context = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
  const maxBytes = 32 * 1024 * 1024;
  async function readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  async function readFile(filePath: string): Promise<Uint8Array>;
  async function readFile(filePath: string, encoding?: 'utf8'): Promise<string | Uint8Array> {
    const reader = getOrThrow(await fs.openBinaryReader(filePath, { noFollow: true }, context));
    try {
      const before = getOrThrow(await reader.info(context));
      if (before.size > maxBytes) throw new Error('Story preview input exceeds the byte limit.');
      const bytes = getOrThrow(await reader.read(0, before.size + 1, context));
      const after = getOrThrow(await reader.info(context));
      if (bytes.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw new Error('Story preview input changed while being read.');
      }
      return encoding === undefined ? bytes : new TextDecoder().decode(bytes);
    } finally {
      await reader.close(BACKGROUND_CONTEXT);
    }
  }
  return {
    realpath: async (filePath) => getOrThrow(await fs.canonicalPath(filePath, context)),
    stat: async (filePath) => {
      const info = getOrThrow(await fs.fileInfo(filePath, context));
      return { size: info.size, isFile: () => info.kind === 'file' };
    },
    readFile,
    mkdir: async (filePath, options) => getOrThrow(await fs.createDir(filePath, options, context)),
    writeFile: (filePath, content) => writeFileAtomic(fs, filePath, content, context, path),
    // Cleanup must remain usable after its caller was cancelled or the session is shutting down.
    rm: async (filePath, options) => getOrThrow(await fs.remove(filePath, options, BACKGROUND_CONTEXT)),
  };
}

type PlatformFileInfo = {
  readonly name: string;
  readonly kind: string;
  readonly size: number;
  readonly mtimeMs: number;
};

function toStyleSystemStats(info: PlatformFileInfo): StyleSystemFileStats {
  return {
    size: info.size,
    mtimeMs: info.mtimeMs,
    isFile: () => info.kind === 'file',
    isDirectory: () => info.kind === 'directory',
    isSymbolicLink: () => info.kind === 'symlink',
  };
}

function toStyleSystemDirEntry(info: PlatformFileInfo): StyleSystemDirEntry {
  return {
    name: info.name,
    isFile: () => info.kind === 'file',
    isDirectory: () => info.kind === 'directory',
    isSymbolicLink: () => info.kind === 'symlink',
  };
}

export function createStyleSystemOs(
  homeDirectory: string | undefined,
  temporaryDirectory: string | undefined,
): StyleSystemOsService {
  return {
    homedir: () => {
      if (!homeDirectory) throw new Error('Style-system requires an injected home directory.');
      return homeDirectory;
    },
    tmpdir: () => {
      if (!temporaryDirectory) throw new Error('Style-system requires an injected temporary directory.');
      return temporaryDirectory;
    },
  };
}

/** Unwrap a Po file result for the Node-shaped host, whose callers detect missing files by `ENOENT`. */
function unwrapNodeResult<T>(result: Result<T, FileError>): T {
  if (!result.ok && result.error.code === 'not_found') {
    throw Object.assign(new Error(result.error.message, { cause: result.error }), { code: 'ENOENT' });
  }
  return getOrThrow(result);
}

/** Adapt injected platform capabilities to the tooling StyleSystemHost contract. */
export function createStyleSystemHost(
  fs: FileSystem,
  options: {
    readonly path: StyleSystemPathService;
    readonly os: StyleSystemOsService;
    readonly moduleLoader?: PoModuleLoaderService;
    readonly signal?: AbortSignal;
  },
): StyleSystemHost {
  const context =
    options.signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(options.signal, BACKGROUND_CONTEXT);
  async function readdir(filePath: string): Promise<string[]>;
  async function readdir(filePath: string, readOptions: { withFileTypes: true }): Promise<StyleSystemDirEntry[]>;
  async function readdir(
    filePath: string,
    readOptions?: { withFileTypes: true },
  ): Promise<string[] | StyleSystemDirEntry[]> {
    const entries = unwrapNodeResult(await fs.listDir(filePath, context));
    return readOptions?.withFileTypes ? entries.map(toStyleSystemDirEntry) : entries.map((entry) => entry.name);
  }
  async function readFile(filePath: string, encoding: BufferEncoding): Promise<string>;
  async function readFile(filePath: string): Promise<Uint8Array>;
  async function readFile(filePath: string, encoding?: BufferEncoding): Promise<string | Uint8Array> {
    if (encoding === undefined) return unwrapNodeResult(await fs.readBinaryFile(filePath, context));
    if (encoding !== 'utf8' && encoding !== 'utf-8') {
      throw new Error(`Unsupported text encoding: ${encoding}`);
    }
    return unwrapNodeResult(await fs.readTextFile(filePath, context));
  }
  const hostFs: StyleSystemFileSystemService = {
    access: async (filePath, mode) => {
      if (fs.access) {
        unwrapNodeResult(await fs.access(filePath, mode, context));
        return;
      }
      if (mode !== undefined && mode !== 0) {
        throw new Error('File access mode checks are unavailable on this host.');
      }
      const exists = unwrapNodeResult(await fs.exists(filePath, context));
      if (!exists) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, access '${filePath}'`), {
          code: 'ENOENT',
        });
      }
    },
    lstat: async (filePath) => toStyleSystemStats(unwrapNodeResult(await fs.fileInfo(filePath, context))),
    mkdir: async (filePath, mkdirOptions) => {
      unwrapNodeResult(await fs.createDir(filePath, mkdirOptions, context));
      return undefined;
    },
    readdir,
    readFile,
    realpath: async (filePath) => unwrapNodeResult(await fs.canonicalPath(filePath, context)),
    rm: async (filePath, rmOptions) => unwrapNodeResult(await fs.remove(filePath, rmOptions, BACKGROUND_CONTEXT)),
    stat: async (filePath) => {
      const info = unwrapNodeResult(
        await (fs.statInfo ? fs.statInfo(filePath, context) : fs.fileInfo(filePath, context)),
      );
      return toStyleSystemStats(info);
    },
    writeFile: async (filePath, data, encoding) => {
      if (typeof data === 'string' && encoding !== undefined && encoding !== 'utf8' && encoding !== 'utf-8') {
        throw new Error(`Unsupported text encoding: ${encoding}`);
      }
      unwrapNodeResult(await fs.writeFile(filePath, data, context));
    },
  };
  const moduleLoader = options.moduleLoader;
  return {
    fs: hostFs,
    path: options.path,
    os: options.os,
    ...(moduleLoader
      ? {
          module: {
            createRequire: (filename) => {
              const parent =
                typeof filename === 'string'
                  ? filename.startsWith('file:')
                    ? new URL(filename)
                    : new URL('file://' + (filename.startsWith('/') ? '' : '/') + filename)
                  : filename;
              const req = moduleLoader.createRequire(parent);
              return Object.assign((specifier: string) => req(specifier, (exports) => exports), {
                resolve: (specifier: string) => moduleLoader.resolve(specifier, parent),
              });
            },
          },
        }
      : {}),
  };
}

function fileUrlToLocalPath(entry: URL, platform: string | undefined): string {
  const decoded = decodeURIComponent(entry.pathname);
  if (platform === 'win32') return decoded.replace(/^\/([A-Za-z]:\/)/, '$1').replace(/\//g, '\\');
  return decoded;
}

/** Build a BundlerChildLauncher backed by Po host process/runtime DI contracts. */
export function createHostBundlerChildLauncher(
  environment: Readonly<Record<string, string | undefined>>,
  hostRuntime?: PoHostRuntimeService,
  hostProcess?: PoHostProcessService,
): BundlerChildLauncher {
  return createBundlerChildLauncher(environment, (entry) => {
    const spawnExtended = hostRuntime?.spawnExtendedProcess;
    const execPath = hostProcess?.execPath;
    if (!spawnExtended || !execPath) {
      throw new Error('Style-system bundler child processes require host extended process spawning.');
    }
    const entryPath = fileUrlToLocalPath(entry, hostProcess.platform);
    const proc = spawnExtended(execPath, [entryPath], {
      env: { ...environment, ELECTRON_RUN_AS_NODE: '1' },
      detached: true,
      stdio: ['ignore', 'ignore', 'inherit'],
      ipc: true,
    });
    const child: ReturnType<BundlerChildLauncher> = {
      get pid() {
        return proc.pid;
      },
      get exitCode() {
        return proc.exitCode;
      },
      get signalCode() {
        return proc.signalCode;
      },
      get connected() {
        return proc.connected === true;
      },
      channel: {
        ref: () => undefined,
        unref: () => proc.unrefChannel?.(),
      },
      on(event: 'error' | 'message', listener: (...args: never[]) => void) {
        proc.on(event as never, listener as never);
        return child;
      },
      once(event: 'exit' | 'disconnect', listener: (...args: never[]) => void) {
        if (event === 'disconnect') {
          proc.once('close', () => (listener as () => void)());
        } else {
          proc.once('exit', listener as never);
        }
        return child;
      },
      send(message, callback) {
        return proc.send?.(message, callback) ?? false;
      },
      disconnect() {
        proc.disconnect?.();
      },
      kill(signal) {
        return proc.kill((typeof signal === 'string' ? signal : undefined) as never);
      },
      ref() {},
      unref() {
        proc.unref?.();
      },
    };
    return child;
  });
}
/** Owns disposable static story-preview artifacts for one trusted workspace. */
export class StoryPreviewService {
  private readonly root: string;
  private readonly path: StyleSystemPath;
  private readonly artifacts = new Map<string, OwnedArtifact>();
  private readonly removing = new Map<string, Promise<void>>();
  private readonly lifetime = new AbortController();
  private readonly active = new Set<Promise<unknown>>();
  private closing?: Promise<void>;

  constructor(
    workspaceRoot: string,
    private readonly dependencies: StoryPreviewServiceDependencies,
    readonly catalog: StyleSystemCatalogService,
    private readonly temporaryDirectory?: string,
    private readonly invocation?: Context.Service.Shape<typeof PoInvocation>,
  ) {
    const resolvedPath = dependencies.path ?? dependencies.host?.path;
    if (resolvedPath === undefined) {
      throw new Error('StoryPreviewService requires an injected path or StyleSystemHost.');
    }
    this.path = resolvedPath;
    this.root = resolvedPath.resolve(workspaceRoot);
  }

  async metadata(input: StoryPreviewMetadataRequest): Promise<StoryPreviewMetadataView> {
    const fs = this.dependencies.files;
    const root = await fs.realpath(this.root);
    const storyPath = await this.resolveContainedPath(root, input.storyPath, 'storyPath');
    if (!STORY_FILE_PATTERN.test(storyPath))
      throw new Error('storyPath must name a .stories.js, .stories.jsx, .stories.ts, or .stories.tsx file');
    const project = await this.resolveProject(root, storyPath, input.appPath);
    const source = await fs.readFile(storyPath, 'utf8');
    return {
      storyPath: relativeWorkspacePath(root, storyPath, this.path),
      appPath: relativeWorkspacePath(root, project.path, this.path),
      projectResolution: project.resolution,
      exports: extractStoryExports(source),
    };
  }

  private async resolveProject(
    root: string,
    storyPath: string,
    requestedPath: string | undefined,
  ): Promise<{ path: string; resolution: StoryPreviewMetadataView['projectResolution'] }> {
    if (requestedPath !== undefined && requestedPath.trim() !== '') {
      return { path: await this.resolveContainedPath(root, requestedPath, 'appPath'), resolution: 'explicit' };
    }
    if (isNativeStory(storyPath)) {
      const native = nativeStoryProject(storyPath, (await this.catalog.read()).projects);
      if (native !== undefined) return { path: this.path.resolve(root, native.appPath), resolution: 'config' };
    }
    let directory = this.path.dirname(storyPath);
    let packagePath: string | undefined;
    while (isContained(root, directory, this.path)) {
      if (await exists(this.path.join(directory, 'style-system.config.yaml'), this.dependencies.files)) {
        return { path: directory, resolution: 'config' };
      }
      if (
        packagePath === undefined &&
        (await exists(this.path.join(directory, 'package.json'), this.dependencies.files))
      )
        packagePath = directory;
      if (directory === root) break;
      directory = this.path.dirname(directory);
    }
    return packagePath === undefined
      ? { path: root, resolution: 'workspace' }
      : { path: packagePath, resolution: 'package' };
  }

  private async exactStory(root: string, storyPath: string, storyExport: string) {
    const fs = this.dependencies.files;
    const source = await fs.readFile(storyPath, 'utf8');
    if (!extractStoryExports(source).some((entry) => entry.exportName === storyExport)) {
      throw new Error(
        `Story export "${storyExport}" was not found in ${relativeWorkspacePath(root, storyPath, this.path)}.`,
      );
    }
    const index = new StoriesIndexService({
      workspaceRoot: root,
      storyFiles: [storyPath],
      searchRoots: [],
      host: this.dependencies.host ?? createReadOnlyStyleSystemHost(this.dependencies.files, this.path),
    });
    const { failures } = await index.initialize();
    const component = index.getComponentByFilePath(storyPath);
    if (component === undefined) {
      const reason = failures[0]?.error ?? 'its default export has no title';
      throw new Error(`The requested story file could not be indexed: ${reason}`);
    }
    return component;
  }

  /** Track ownership until the underlying work and its cleanup both settle. */
  private async track<T>(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const lifetime = this.lifetime.signal;
    const combined = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    combined.throwIfAborted();
    const pending = Promise.resolve().then(() => {
      combined.throwIfAborted();
      return run(combined);
    });
    this.active.add(pending);
    try {
      return await pending;
    } finally {
      this.active.delete(pending);
    }
  }

  private async withPreview<R, T>(
    signal: AbortSignal,
    theme: () => Promise<ThemedConfig>,
    acquire: (config: DesignSystemConfig) => Promise<R>,
    use: (resource: R, themed: ThemedConfig) => Promise<T>,
    release?: (resource: R) => Promise<void>,
  ): Promise<T> {
    signal.throwIfAborted();
    // The standalone CLI has no mounted invocation.
    if (!this.invocation) {
      const themed = await theme();
      try {
        signal.throwIfAborted();
        const resource = await acquire(themed.config);
        try {
          return await use(resource, themed);
        } finally {
          await release?.(resource);
        }
      } finally {
        await themed.cleanup();
      }
    }
    const program = Effect.scoped(
      Effect.gen(function* () {
        const themed = yield* Effect.acquireRelease(
          Effect.tryPromise({ try: theme, catch: (cause) => new Cause.UnknownError(cause) }),
          (value) => Effect.promise(() => value.cleanup()),
        );
        const resource = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => {
              signal.throwIfAborted();
              return acquire(themed.config);
            },
            catch: (cause) => new Cause.UnknownError(cause),
          }),
          (value) => (release ? Effect.promise(() => release(value)) : Effect.void),
        );
        // Tooling cannot interrupt an active render. Drain it before releasing the renderer and CSS.
        return yield* Effect.uninterruptible(
          Effect.tryPromise({
            try: () => use(resource, themed),
            catch: (cause) => new Cause.UnknownError(cause),
          }),
        );
      }),
    );
    const exit = await this.invocation.runExit(program, { signal });
    if (Exit.isSuccess(exit)) return exit.value;
    signal.throwIfAborted();
    const failure = Cause.squash(exit.cause);
    const reason = Cause.isUnknownError(failure) ? failure.cause : failure;
    throw reason instanceof Error ? reason : new Error('Preview failed.', { cause: reason });
  }

  build(input: StoryPreviewBuildInput, signal?: AbortSignal): Promise<StoryPreviewBuildResult> {
    return this.track(signal, (activeSignal) => this.buildPreview(input, activeSignal));
  }

  private async buildPreview(input: StoryPreviewBuildInput, signal: AbortSignal): Promise<StoryPreviewBuildResult> {
    const fs = this.dependencies.files;
    if (!STORY_EXPORT_PATTERN.test(input.storyExport)) {
      throw new Error('storyExport must be an exact JavaScript named export');
    }

    const root = await fs.realpath(this.root);
    const appPath = await this.resolveContainedPath(root, input.appPath, 'appPath');
    const storyPath = await this.resolveContainedPath(root, input.storyPath, 'storyPath');
    if (!STORY_FILE_PATTERN.test(storyPath))
      throw new Error('storyPath must name a .stories.js, .stories.jsx, .stories.ts, or .stories.tsx file');
    await this.exactStory(root, storyPath, input.storyExport);

    this.dependencies.invalidateConfig?.();
    const [source, loaded] = await Promise.all([fs.readFile(storyPath, 'utf8'), this.dependencies.loadConfig(appPath)]);

    let artifactDirectory: string | undefined;
    try {
      const html = await this.withPreview(
        signal,
        () => themedConfig(appPath, loaded, input.theme, fs, this.path, input.defaultColorScheme),
        async (config) => this.dependencies.createBundler(config),
        async (bundler, themed) => {
          const { config } = themed;
          const runInSlot: <T>(work: () => Promise<T>, signal?: AbortSignal) => Promise<T> = withRenderSlot;
          const rendered = await runInSlot(() => {
            // A request abandoned while queued for a slot must not start a build.
            signal.throwIfAborted();
            return bundler.prerenderComponent({
              componentPath: storyPath,
              storyName: input.storyExport,
              args: input.args,
              darkMode: themed.darkMode,
              appPath,
              themePath: config.themeProvider,
              cssFiles: config.cssFiles,
              rootComponent: config.rootComponent,
              unistylesConfig: config.unistylesConfig,
            });
          }, signal);

          const htmlPath = await fs.realpath(rendered.htmlFilePath);
          const candidateDirectory = this.path.dirname(htmlPath);
          const temporaryRoot = this.path.join(appPath, '.tmp');
          if (candidateDirectory === temporaryRoot || !isContained(temporaryRoot, candidateDirectory, this.path)) {
            throw new Error('Style-system returned a preview artifact outside the project temporary directory');
          }
          artifactDirectory = candidateDirectory;
          // The caller is gone; the catch below removes the artifact nobody will dispose.
          signal.throwIfAborted();
          return fs.readFile(htmlPath, 'utf8');
        },
      );
      if (artifactDirectory === undefined) throw new Error('Missing preview artifact directory.');
      const handle = this.dependencies.createHandle();
      signal.throwIfAborted();
      this.artifacts.set(handle, { directory: artifactDirectory });
      return {
        handle,
        html,
        storyPath: relativeWorkspacePath(root, storyPath, this.path),
        storyExport: input.storyExport,
        sourceSha256: sha256(source),
      };
    } catch (reason) {
      if (artifactDirectory !== undefined) {
        try {
          await fs.rm(artifactDirectory, { recursive: true, force: true });
        } catch {
          this.artifacts.set(this.dependencies.createHandle(), { directory: artifactDirectory });
        }
      }
      throw reason instanceof Error ? reason : new Error('Preview build failed.', { cause: reason });
    }
  }

  /** Renders a fresh source-backed PNG. This does not preserve transient iframe interaction state. */
  exportImage(
    input: StoryPreviewBuildInput,
    signal?: AbortSignal,
    options?: StoryPreviewExportImageOptions,
  ): Promise<StoryPreviewImageResult> {
    return this.track(signal, (activeSignal) => this.renderImage(input, activeSignal, options));
  }

  private async renderImage(
    input: StoryPreviewBuildInput,
    signal: AbortSignal,
    options?: StoryPreviewExportImageOptions,
  ): Promise<StoryPreviewImageResult> {
    const fs = this.dependencies.files;
    if (!STORY_EXPORT_PATTERN.test(input.storyExport)) {
      throw new Error('storyExport must be an exact JavaScript named export');
    }
    const root = await fs.realpath(this.root);
    const appPath = await this.resolveContainedPath(root, input.appPath, 'appPath');
    const storyPath = await this.resolveContainedPath(root, input.storyPath, 'storyPath');
    if (!STORY_FILE_PATTERN.test(storyPath))
      throw new Error('storyPath must name a .stories.js, .stories.jsx, .stories.ts, or .stories.tsx file');

    this.dependencies.invalidateConfig?.();
    const [source, loaded] = await Promise.all([fs.readFile(storyPath, 'utf8'), this.dependencies.loadConfig(appPath)]);

    const imageDirectory =
      this.temporaryDirectory === undefined ? undefined : this.path.join(this.temporaryDirectory, 'previews');
    let ownedImagePath: string | undefined;
    let retained = false;
    try {
      const result = await this.withPreview(
        signal,
        () => themedConfig(appPath, loaded, input.theme, fs, this.path, input.defaultColorScheme),
        async (config) => this.dependencies.createRenderer(config, appPath, imageDirectory),
        async (renderer, themed): Promise<StoryPreviewImageResult> => {
          const component = await this.exactStory(root, storyPath, input.storyExport);
          signal.throwIfAborted();
          const viewport = themed.config.viewport;
          const rendered = await renderer.renderComponent(component, {
            storyName: input.storyExport,
            darkMode: themed.darkMode,
            // Native projects declare a phone viewport; without it the renderer falls back to desktop size.
            ...(viewport === undefined ? {} : { width: viewport.width, height: viewport.height }),
            ...(options?.priority === undefined ? {} : { priority: options.priority }),
            signal,
          });
          const [renderedImagePath, imageRoot] = await Promise.all([
            fs.realpath(rendered.imagePath),
            fs.realpath(imageDirectory ?? this.dependencies.rendererTemporaryRoot()),
          ]);
          if (renderedImagePath === imageRoot || !isContained(imageRoot, renderedImagePath, this.path)) {
            throw new Error('Style-system returned an image artifact outside its temporary directory');
          }
          const imageStat = await fs.stat(renderedImagePath);
          if (!imageStat.isFile()) throw new Error('Style-system returned a non-regular PNG image');
          ownedImagePath = renderedImagePath;
          signal.throwIfAborted();
          if (imageStat.size > MAX_IMAGE_BYTES) throw new Error('Style-system returned an oversized PNG image');
          const image = await fs.readFile(renderedImagePath);
          signal.throwIfAborted();
          if (image.length !== imageStat.size) throw new Error('Style-system PNG changed while it was being read');
          const { width, height } = pngDimensions(image);
          return {
            data: Schema.encodeSync(Schema.Uint8ArrayFromBase64)(image),
            mimeType: 'image/png',
            captureId: this.dependencies.createHandle(),
            width,
            height,
            storyPath: relativeWorkspacePath(root, storyPath, this.path),
            storyExport: input.storyExport,
            sourceSha256: sha256(source),
          };
        },
        (renderer) => renderer.dispose(),
      );
      signal.throwIfAborted();
      retained = (options?.retainImage ?? true) && this.temporaryDirectory !== undefined;
      return result;
    } finally {
      if (ownedImagePath !== undefined && !retained) await fs.rm(ownedImagePath, { force: true });
    }
  }

  async dispose(handle: string): Promise<boolean> {
    const fs = this.dependencies.files;
    const artifact = this.artifacts.get(handle);
    if (artifact === undefined) return false;
    let pending = this.removing.get(handle);
    if (pending === undefined) {
      pending = fs
        .rm(artifact.directory, { recursive: true, force: true })
        .then(() => {
          this.artifacts.delete(handle);
        })
        .finally(() => {
          this.removing.delete(handle);
        });
      this.removing.set(handle, pending);
    }
    await pending;
    return true;
  }

  close(): Promise<void> {
    this.lifetime.abort();
    // Do not race a non-interruptible renderer or file read with ownership cleanup.
    if (this.closing) return this.closing;
    const pending = Promise.allSettled(this.active).then(() => this.disposeAll());
    this.closing = pending;
    void pending.catch(() => {
      // Allow a subsequent close() to retry failed artifact removals.
      if (this.closing === pending) this.closing = undefined;
    });
    return pending;
  }

  async disposeAll(): Promise<void> {
    const handles = [...this.artifacts.keys()];
    if (handles.length === 0) return;
    const failures: unknown[] = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < handles.length) {
        const handle = handles[cursor++]!;
        try {
          await this.dispose(handle);
        } catch (error) {
          failures.push(error);
        }
      }
    };
    const count = Math.min(CLEANUP_CONCURRENCY, handles.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
    if (failures.length === 1) {
      const [failure] = failures;
      throw failure instanceof Error ? failure : new Error('Preview artifact removal failed.', { cause: failure });
    }
    if (failures.length > 1) {
      throw new AggregateError(failures, 'Preview artifact removals failed.');
    }
  }

  private async resolveContainedPath(root: string, inputPath: string, field: string): Promise<string> {
    const fs = this.dependencies.files;
    if (inputPath.trim() === '') throw new Error(`${field} is required`);
    const candidate = this.path.isAbsolute(inputPath) ? inputPath : this.path.resolve(root, inputPath);
    const canonical = await fs.realpath(candidate);
    if (!isContained(root, canonical, this.path)) throw new Error(`${field} must remain inside the workspace root`);
    return canonical;
  }
}

export type {
  StoryPreviewBuildInput,
  StoryPreviewBuildResult,
  StoryPreviewExportImageOptions,
  StoryPreviewImageResult,
  StoryPreviewRenderer,
  StoryPreviewServiceDependencies,
} from './type';
