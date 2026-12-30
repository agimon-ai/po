import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  resetStyleSystemConfigCache,
  StoriesIndexService,
  StyleSystemConfigLoader,
  type StyleSystemDirEntry,
  type StyleSystemFileStats,
  type StyleSystemFileSystemService,
  type StyleSystemHost,
  type StyleSystemPathService,
} from '@agimon-ai/po-style-system-tooling';
import { Cause, type Context, Effect, Exit, Option } from 'effect';

import type {
  StyleSystemCatalogProject,
  StyleSystemCatalogRequest,
  StyleSystemCatalogView,
  StyleSystemSubsystem,
} from '../../types/styleSystemCatalog';
import type { DesignCheckFileSystem } from '../designCheck/type';
import type { StyleSystemPath } from '../stylePath';
import type { StyleIndexes } from '../workspaceEngine';

const CONFIG_FILE = 'style-system.config.yaml';
const EXCLUDED: readonly string[] = Object.freeze([
  'node_modules',
  '.git',
  '.tmp',
  'tmp',
  '.cache',
  '.nx',
  '.nx-cache',
  'dist',
  'build',
  'generated',
  'coverage',
  'templates',
]);
const CONCURRENCY = 4;
const MAX_STORIES = 5000;
const MAX_CONFIGS = 512;
const NATIVE_STORY = /\.native\.stories\.(?:js|jsx|ts|tsx)$/u;

export function isNativeStory(storyPath: string): boolean {
  return NATIVE_STORY.test(storyPath);
}

export function storyComponentStem(storyPath: string): string {
  return storyPath.replace(/(?:\.native)?\.stories\.(?:js|jsx|ts|tsx)$/u, '');
}

type ReadOnlyFiles = Pick<DesignCheckFileSystem, 'realpath' | 'readFile'> &
  Partial<Pick<DesignCheckFileSystem, 'lstat' | 'readdir'>> & {
    readonly stat?: (filePath: string) => Promise<{
      readonly size?: number;
      readonly mtimeMs?: number;
      isFile(): boolean;
      isDirectory?(): boolean;
      isSymbolicLink?(): boolean;
    }>;
  };

function toPathService(source: StyleSystemPath): StyleSystemPathService {
  const maybeFull = source as Partial<StyleSystemPathService>;
  const sep = source.sep;
  const basename =
    maybeFull.basename ??
    ((filePath: string, suffix?: string) => {
      const trimmed = filePath.replace(/[/\\]+$/u, '');
      const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
      const base = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
      return suffix && base.endsWith(suffix) ? base.slice(0, -suffix.length) : base;
    });
  const extname =
    maybeFull.extname ??
    ((filePath: string) => {
      const base = basename(filePath);
      const dot = base.lastIndexOf('.');
      return dot > 0 ? base.slice(dot) : '';
    });
  const normalize = maybeFull.normalize ?? ((filePath: string) => source.join(filePath));
  const parse =
    maybeFull.parse ??
    ((filePath: string) => {
      const dir = source.dirname(filePath);
      const base = basename(filePath);
      const ext = extname(base);
      const name = ext ? base.slice(0, -ext.length) : base;
      const root = source.isAbsolute(filePath) ? (filePath.match(/^[A-Za-z]:[/\\]|^[/\\]/u)?.[0] ?? sep) : '';
      return { root, dir, base, ext, name };
    });
  return {
    sep,
    basename,
    dirname: source.dirname,
    extname,
    isAbsolute: source.isAbsolute,
    join: source.join,
    normalize,
    parse,
    relative: source.relative,
    resolve: source.resolve,
  };
}

/** Build a read-only StyleSystemHost from injected filesystem + path primitives. */
export function createReadOnlyStyleSystemHost(fs: ReadOnlyFiles, path: StyleSystemPath): StyleSystemHost {
  const toStats = (info: {
    readonly size?: number;
    readonly mtimeMs?: number;
    isFile(): boolean;
    isDirectory?(): boolean;
    isSymbolicLink?(): boolean;
  }): StyleSystemFileStats => ({
    size: info.size ?? 0,
    mtimeMs: info.mtimeMs ?? 0,
    isFile: () => info.isFile(),
    isDirectory: () => info.isDirectory?.() ?? false,
    isSymbolicLink: () => info.isSymbolicLink?.() ?? false,
  });
  async function readdir(filePath: string): Promise<string[]>;
  async function readdir(filePath: string, readOptions: { withFileTypes: true }): Promise<StyleSystemDirEntry[]>;
  async function readdir(
    filePath: string,
    readOptions?: { withFileTypes: true },
  ): Promise<string[] | StyleSystemDirEntry[]> {
    if (!fs.readdir) throw new Error('Read-only host does not support readdir.');
    const entries = await fs.readdir(filePath, { withFileTypes: true });
    return readOptions?.withFileTypes
      ? entries.map((entry) => ({
          name: entry.name,
          isFile: () => entry.isFile(),
          isDirectory: () => entry.isDirectory(),
          isSymbolicLink: () => entry.isSymbolicLink(),
        }))
      : entries.map((entry) => entry.name);
  }
  async function readFile(filePath: string, encoding: BufferEncoding): Promise<string>;
  async function readFile(filePath: string): Promise<Uint8Array>;
  async function readFile(filePath: string, encoding?: BufferEncoding): Promise<string | Uint8Array> {
    if (encoding === undefined) return fs.readFile(filePath);
    if (encoding !== 'utf8' && encoding !== 'utf-8') throw new Error(`Unsupported text encoding: ${encoding}`);
    return fs.readFile(filePath, 'utf8');
  }
  const stat = async (filePath: string): Promise<StyleSystemFileStats> => {
    if (fs.stat) return toStats(await fs.stat(filePath));
    if (fs.lstat) return toStats(await fs.lstat(filePath));
    throw new Error('Read-only host does not support stat.');
  };
  const hostFs: StyleSystemFileSystemService = {
    access: async (filePath) => {
      await stat(filePath);
    },
    lstat: async (filePath) => (fs.lstat ? toStats(await fs.lstat(filePath)) : stat(filePath)),
    mkdir: async () => {
      throw new Error('Read-only host cannot write files.');
    },
    readdir,
    readFile,
    realpath: (filePath) => fs.realpath(filePath),
    rm: async () => {
      throw new Error('Read-only host cannot remove files.');
    },
    stat,
    writeFile: async () => {
      throw new Error('Read-only host cannot write files.');
    },
  };
  return {
    fs: hostFs,
    path: toPathService(path),
    os: {
      homedir: () => {
        throw new Error('Style-system requires an injected home directory.');
      },
      tmpdir: () => {
        throw new Error('Style-system requires an injected temporary directory.');
      },
    },
  };
}

function projectDisplayName(appPath: string): string {
  const normalized = appPath.replaceAll(String.fromCharCode(92), '/');
  if (!normalized || normalized === '.') return 'workspace';
  return normalized.split('/').filter(Boolean).at(-1) ?? normalized;
}

/**
 * Resolves a project's subsystem identity using explicit config.subsystem.id, then config.brand,
 * then canonical project appPath. Never uses shared preset names such as po-plugin or po-components.
 */
export function resolveProjectSubsystem(project: {
  appPath: string;
  settings: Record<string, unknown>;
}): StyleSystemSubsystem {
  const rawSubsystem =
    project.settings.subsystem && typeof project.settings.subsystem === 'object'
      ? (project.settings.subsystem as { id?: unknown; label?: unknown })
      : undefined;
  const configId = typeof rawSubsystem?.id === 'string' && rawSubsystem.id.trim() ? rawSubsystem.id.trim() : undefined;
  const configLabel =
    typeof rawSubsystem?.label === 'string' && rawSubsystem.label.trim() ? rawSubsystem.label.trim() : undefined;
  const brand =
    typeof project.settings.brand === 'string' && project.settings.brand.trim()
      ? project.settings.brand.trim()
      : undefined;

  if (configId) {
    return {
      id: configId,
      label: configLabel ?? projectDisplayName(project.appPath),
      source: 'config',
      ...(brand ? { brand } : {}),
    };
  }
  if (brand) {
    return {
      id: brand,
      label: configLabel ?? brand,
      source: 'brand',
      brand,
    };
  }
  return {
    id: project.appPath,
    label: configLabel ?? projectDisplayName(project.appPath),
    source: 'project',
  };
}

/**
 * A native story imports react-native, which only a react-native-web bundle can build, so it
 * renders in the workspace's native app rather than the web package that happens to hold it.
 */
export function nativeStoryProject(
  storyPath: string,
  projects: readonly StyleSystemCatalogProject[],
): StyleSystemCatalogProject | undefined {
  if (!isNativeStory(storyPath)) return undefined;
  // ponytail: with several native projects the first by path wins (po-native over po-native-components
  // here); a config field naming the native story host is the upgrade if that ever picks wrong.
  return projects
    .filter((project) => project.bundler === 'vite-react-native' && project.error === undefined)
    .sort((a, b) => a.appPath.localeCompare(b.appPath))[0];
}

function contained(root: string, candidate: string, path: StyleSystemPath): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function relative(root: string, file: string, path: StyleSystemPath): string {
  return path.relative(root, file).split(path.sep).join('/') || '.';
}

interface CatalogCacheEntry {
  generation: number;
  pending: Promise<StyleSystemCatalogView>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
  expiresAt?: number;
}

/**
 * Session-generation deduplication cache for catalog discovery results. Callers opt in with an
 * explicit equivalence key (canonical root + permission/environment scope); refresh advances the
 * generation so stale scans cannot overwrite newer ones, and each caller cancels independently.
 */
export interface CatalogDiscoveryCache {
  read(
    key: string,
    scan: (signal: AbortSignal) => Promise<StyleSystemCatalogView>,
    options?: { readonly refresh?: boolean; readonly signal?: AbortSignal },
  ): Promise<StyleSystemCatalogView>;
}

function waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, onCancel: () => void): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onCancel();
    return Promise.reject(signal.reason);
  }
  return runAtBoundary(
    Effect.callback<T, Cause.UnknownError>((resume) => {
      const onAbort = () => {
        onCancel();
        resume(Effect.fail(new Cause.UnknownError(signal.reason)));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resume(Effect.succeed(value));
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          resume(Effect.fail(new Cause.UnknownError(error)));
        },
      );
      return Effect.sync(() => {
        signal.removeEventListener('abort', onAbort);
      });
    }),
  ).catch((error: unknown) => {
    if (signal.aborted) throw signal.reason;
    throw error;
  });
}

export function createCatalogDiscoveryCache(): CatalogDiscoveryCache {
  const entries = new Map<string, CatalogCacheEntry>();
  return {
    read(key, scan, options) {
      const signal = options?.signal;
      if (signal?.aborted) return Promise.reject(signal.reason);
      // Retire old discovery results even if no caller explicitly refreshes that checkout.
      const now = Date.now();
      for (const [id, cached] of entries) {
        if (cached.expiresAt !== undefined && cached.expiresAt <= now) entries.delete(id);
      }
      let entry = entries.get(key);
      if (options?.refresh || entry === undefined) {
        if (options?.refresh) resetStyleSystemConfigCache();
        const generation = (entry?.generation ?? 0) + 1;
        const controller = new AbortController();
        const created: CatalogCacheEntry = {
          generation,
          pending: undefined as unknown as Promise<StyleSystemCatalogView>,
          controller,
          waiters: 0,
          settled: false,
        };
        created.pending = Promise.resolve().then(() => scan(controller.signal));
        created.pending.then(
          () => {
            created.settled = true;
            created.expiresAt = Date.now() + 60_000;
            // Never evict ongoing discovery or hold every retired session's environment forever.
            for (const [id, cached] of entries) {
              if (entries.size <= 8) break;
              if (cached.settled) entries.delete(id);
            }
          },
          () => {
            created.settled = true;
            if (entries.get(key) === created) entries.delete(key);
          },
        );
        entries.set(key, created);
        entry = created;
      }
      const held = entry;
      held.waiters += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        held.waiters -= 1;
        if (!held.settled && held.waiters <= 0) {
          held.controller.abort(new Error('Catalog discovery cancelled.'));
          if (entries.get(key) === held) entries.delete(key);
        }
      };
      return waitWithAbort(held.pending, signal, release).finally(() => {
        released = true;
      });
    },
  };
}

export interface StyleSystemCatalogOptions {
  readonly indexes?: StyleIndexes;
  readonly cache?: CatalogDiscoveryCache;
  readonly scopeKey?: string;
  readonly host?: StyleSystemHost;
  readonly path?: StyleSystemPath;
}

export class StyleSystemCatalogService {
  private pending?: Promise<StyleSystemCatalogView>;
  private generation = 0;
  private readonly path: StyleSystemPath;

  constructor(
    private readonly workspaceRoot: string,
    private readonly fs: DesignCheckFileSystem,
    private readonly invocation?: Context.Service.Shape<typeof PoInvocation>,
    private readonly options: StyleSystemCatalogOptions = {},
  ) {
    const resolvedPath = options.path ?? options.host?.path;
    if (resolvedPath === undefined) {
      throw new Error('StyleSystemCatalogService requires an injected path or StyleSystemHost.');
    }
    this.path = resolvedPath;
  }
  private resolvedHost(): StyleSystemHost {
    return this.options.host ?? createReadOnlyStyleSystemHost(this.fs, this.path);
  }
  private loader(root: string) {
    const { fs } = this;
    return new StyleSystemConfigLoader(
      root,
      {
        realpath: (file) => fs.realpath(file),
        readFile: (file) => fs.readFile(file, 'utf8'),
        readdir: async (directory) => (await fs.readdir(directory, { withFileTypes: true })).map((entry) => entry.name),
      },
      this.resolvedHost(),
    );
  }

  read(request: StyleSystemCatalogRequest = {}, signal?: AbortSignal): Promise<StyleSystemCatalogView> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const { cache, scopeKey } = this.options;
    if (cache && scopeKey !== undefined) {
      const key = JSON.stringify([this.path.resolve(this.workspaceRoot), scopeKey]);
      return cache.read(key, (scanSignal) => this.scan(scanSignal), {
        refresh: request.refresh,
        signal,
      });
    }
    if (request.refresh) {
      resetStyleSystemConfigCache();
      this.generation += 1;
      this.pending = undefined;
    }
    if (this.pending === undefined) {
      const generation = this.generation;
      const pending = this.scan(signal);
      this.pending = pending;
      void pending.catch(() => {
        if (this.pending === pending && this.generation === generation) this.pending = undefined;
      });
    }
    return this.pending;
  }

  /**
   * The native app that renders a native story title when appPath cannot build react-native, so a
   * caller may name the plugin package that holds the story. Undefined keeps appPath, including
   * when the workspace cannot be scanned: routing is advisory and the render reports its own error.
   */
  async nativeStoryApp(componentName: string, appPath: string): Promise<string | undefined> {
    const root = await this.fs.realpath(this.workspaceRoot);
    const app = await this.loader(root)
      .resolveProject(appPath)
      .catch(() => undefined);
    if (app?.config.bundler === 'vite-react-native') return undefined;
    const view = await this.read().catch(() => undefined);
    const story = view?.components.find(
      (component) => component.title === componentName && isNativeStory(component.storyPath),
    );
    return story?.projectPath === undefined
      ? undefined
      : this.path.resolve(await this.fs.realpath(this.workspaceRoot), story.projectPath);
  }

  private async mapBounded<A, B>(
    items: readonly A[],
    probe: (item: A) => Promise<B>,
    signal?: AbortSignal,
  ): Promise<B[]> {
    signal?.throwIfAborted();
    if (!items.length) return [];
    if (!this.invocation) {
      const results: B[] = [];
      for (const item of items) {
        signal?.throwIfAborted();
        results.push(await probe(item));
      }
      return results;
    }
    const program = Effect.forEach(
      items,
      (item) => Effect.tryPromise({ try: () => probe(item), catch: (cause) => new Cause.UnknownError(cause) }),
      { concurrency: CONCURRENCY },
    );
    const exit = await this.invocation.runExit(program, { signal });
    signal?.throwIfAborted();
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      throw Option.isSome(failure) ? failure.value.cause : Cause.squash(exit.cause);
    }
    return exit.value;
  }

  private async scan(signal?: AbortSignal): Promise<StyleSystemCatalogView> {
    signal?.throwIfAborted();
    const { fs, path } = this;
    const root = await fs.realpath(this.workspaceRoot);
    const catalog: StyleSystemCatalogView = { projects: [], components: [], diagnostics: [], truncated: false };
    const packageManifests: string[] = [];
    Object.defineProperty(catalog, 'packageManifests', { value: packageManifests });
    const configs: string[] = [];
    const stories: string[] = [];
    const diagnostic = (file: string, reason: unknown): void => {
      if (catalog.diagnostics.length < 100)
        catalog.diagnostics.push({
          path: relative(root, file, path),
          message: (reason instanceof Error ? reason.message : String(reason)).split(root).join('.'),
        });
    };
    const walk = async (directory: string): Promise<void> => {
      signal?.throwIfAborted();
      if (!contained(root, await fs.realpath(directory), path)) {
        diagnostic(directory, 'Directory escapes the workspace.');
        return;
      }
      const entries = await fs.readdir(directory, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const file = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!entry.name.startsWith('.') && !EXCLUDED.includes(entry.name)) {
            try {
              await walk(file);
            } catch (reason) {
              signal?.throwIfAborted();
              diagnostic(file, reason);
            }
          }
        } else if (entry.isFile() && entry.name === 'package.json') {
          if (packageManifests.length < 2048) packageManifests.push(relative(root, file, path));
          else catalog.truncated = true;
        } else if (entry.isFile() && (entry.name === CONFIG_FILE || /\.stories\.(?:ts|tsx)$/u.test(entry.name))) {
          signal?.throwIfAborted();
          const canonical = await fs.realpath(file);
          if (!contained(root, canonical, path)) {
            diagnostic(file, 'File escapes the workspace.');
            continue;
          }
          if ((await fs.lstat(canonical)).size > 1024 * 1024) {
            diagnostic(file, 'Metadata file exceeds the 1 MiB discovery limit.');
            catalog.truncated = true;
            continue;
          }
          if (entry.name === CONFIG_FILE) {
            if (configs.length < MAX_CONFIGS) configs.push(canonical);
            else catalog.truncated = true;
          } else if (stories.length < MAX_STORIES) stories.push(canonical);
          else catalog.truncated = true;
        }
      }
    };
    await walk(root);
    let sharedTags = ['style-system'];
    const loader = this.loader(root);
    const loaded = await this.mapBounded(
      configs,
      async (file) => {
        const directory = path.dirname(file);
        // The public loader parses YAML and validates root:true.
        const workspace = await loader.loadRoot(directory).catch(() => undefined);
        if (workspace !== undefined) return { file, workspace };
        try {
          return { file, resolved: await loader.resolveProject(directory) };
        } catch (reason) {
          return { file, reason };
        }
      },
      signal,
    );
    // Commit in discovery order, independent of probe completion order.
    for (const { file, workspace, resolved, reason } of loaded) {
      const appPath = relative(root, path.dirname(file), path);
      const project: StyleSystemCatalogProject = {
        appPath,
        configPath: relative(root, file, path),
        subsystem: resolveProjectSubsystem({ appPath, settings: {} }),
        settings: {},
        provenance: { presets: [] },
      };
      if (workspace !== undefined) {
        if (path.dirname(file) === root) {
          sharedTags = workspace.sharedComponentTags ?? sharedTags;
          catalog.workspace = {
            configPath: relative(root, file, path),
            settings: { ...workspace },
            sharedComponentTags: sharedTags,
          };
        }
        continue;
      }
      if (resolved !== undefined) {
        project.effectiveRole = resolved.effectiveRole;
        project.settings = { ...resolved.config };
        project.provenance = { presets: resolved.appliedPresets, projectConfigPath: relative(root, file, path) };
        project.preset = resolved.appliedPresets.at(-1);
        project.bundler = resolved.config.bundler;
        project.subsystem = resolveProjectSubsystem(project);
      } else {
        project.error = (reason instanceof Error ? reason.message : String(reason)).split(root).join('.');
        diagnostic(file, reason);
      }
      catalog.projects.push(project);
    }
    // ponytail: bounded metadata index, explicit refresh replaces watchers; add server paging if repositories exceed this ceiling.
    const index = new StoriesIndexService({
      workspaceRoot: root,
      storyFiles: stories,
      searchRoots: [],
      concurrency: CONCURRENCY,
      host: this.resolvedHost(),
    });
    const result = await index.initialize();
    for (const failure of result.failures) diagnostic(failure.filePath, failure.error);
    const projects = [...catalog.projects].sort((a, b) => b.appPath.length - a.appPath.length);
    const components = await this.mapBounded(
      index.getAllComponents(),
      async (component) => ({
        component,
        canonical: await fs.realpath(component.filePath),
      }),
      signal,
    );
    for (const { component, canonical } of components) {
      if (!contained(root, canonical, path)) {
        diagnostic(component.filePath, 'Story escapes the workspace.');
        continue;
      }
      const project =
        nativeStoryProject(canonical, projects) ??
        projects.find((candidate) => contained(path.resolve(root, candidate.appPath), canonical, path));
      const storyPath = relative(root, canonical, path);
      const isNative = isNativeStory(storyPath) || project?.bundler === 'vite-react-native';
      catalog.components.push({
        storyPath,
        title: component.title,
        tags: component.tags,
        exports: component.storyExports.map((exportName, offset) => ({ exportName, label: component.stories[offset] })),
        projectPath: project?.appPath,
        shared: component.tags.some((tag) => sharedTags.includes(tag)),
        ...(project ? { subsystem: project.subsystem } : {}),
        platform: isNative ? 'native' : 'web',
        componentStem: storyComponentStem(storyPath),
      });
    }
    if (this.options.indexes) catalog.components = this.options.indexes.components(catalog.components);
    else catalog.components.sort((a, b) => a.title.localeCompare(b.title) || a.storyPath.localeCompare(b.storyPath));
    return catalog;
  }
}
