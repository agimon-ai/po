import { BACKGROUND_CONTEXT, withAbortSignal, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, Schema } from 'effect';

import { CONFIG_DIRECTORIES, CONFIG_FILENAMES } from '../../constants/config';
import { ReviewFailure } from '../../dataTypes/reviewErrors';
import { vibeLintConfigSchema } from '../../schemas/vibeLint';
import type {
  IConfigLoader,
  IConfigMerger,
  IPluginResolver,
  LocatedConfig,
  ResolvedConfig,
  VibeLintConfig,
} from '../../types/vibeLint';
import { parseYaml } from '../parseYaml';
import { reviewIO, runReview } from '../reviewLimiter';
import type { ConfigLoaderOptions } from './type';

/** Configuration discovery is bounded by the admitted workspace, except explicit home config. */
export class ConfigLoader implements IConfigLoader {
  private readonly configCache = new Map<string, Promise<ResolvedConfig>>();
  private readonly documents = new Map<string, Effect.Effect<VibeLintConfig | undefined, ReviewFailure>>();
  private readonly workspaceRoot: string;

  readonly #configMerger: IConfigMerger;
  readonly #pluginResolver: IPluginResolver;
  constructor(
    private readonly fs: FileSystem,
    pluginResolver: IPluginResolver,
    configMerger: IConfigMerger,
    private readonly options: ConfigLoaderOptions,
    private readonly prepareDocument = (text: string): VibeLintConfig =>
      Schema.decodeUnknownSync(vibeLintConfigSchema)(parseYaml(text)),
  ) {
    this.#configMerger = configMerger;
    this.#pluginResolver = pluginResolver;
    this.workspaceRoot = this.options.path.resolve(options.workspaceRoot);
  }

  load(filePath: string): Promise<ResolvedConfig> {
    const absolute = this.options.path.resolve(this.workspaceRoot, filePath);
    if (!this.inside(absolute))
      return Promise.reject(new Error(`File is outside the vibe-lint workspace: ${filePath}`));
    const directory = this.options.path.dirname(absolute);
    const cached = this.configCache.get(directory);
    if (cached) return cached;
    const pending = runReview(this.loadUncached(absolute), this.options.invocation, this.options.signal).catch(
      (error: unknown) => {
        if (this.configCache.get(directory) === pending) this.configCache.delete(directory);
        throw error instanceof Error
          ? error
          : new Error('Could not load the vibe-lint configuration.', { cause: error });
      },
    );
    this.configCache.set(directory, pending);
    return pending;
  }

  invalidate(_filePath?: string): void {
    // Config inheritance and rigs can affect several nested roots. Invalidate together.
    this.configCache.clear();
    this.documents.clear();
  }

  private loadUncached(filePath: string) {
    return Effect.gen({ self: this }, function* () {
      let directory = this.options.path.dirname(filePath);
      if (yield* this.#exists(filePath)) {
        const info = getOrThrow(
          yield* reviewIO((signal) => this.fs.fileInfo(filePath, withAbortSignal(signal, BACKGROUND_CONTEXT))),
        );
        if (info.kind === 'directory') directory = filePath;
      }
      const hierarchy: LocatedConfig[] = [];
      for (let current = directory; this.inside(current); current = this.options.path.dirname(current)) {
        const config = (yield* this.#readFirst(CONFIG_FILENAMES.map((name) => this.options.path.join(current, name))))
          ?.config;
        if (config) hierarchy.push({ directory: current, config });
        if (current === this.workspaceRoot || config?.root === true) break;
      }
      hierarchy.reverse();
      const shared = hierarchy.find((entry) => entry.directory === this.workspaceRoot);
      const home = yield* this.#readFirst(
        CONFIG_DIRECTORIES.map((name) => this.options.path.join(this.options.homeDirectory, name, 'config.yaml')),
      );
      const homeConfig = home?.config;
      const privateConfig = yield* this.#readFirst(
        CONFIG_DIRECTORIES.map((name) => this.options.path.join(this.workspaceRoot, name, 'config.yaml')),
      );
      if (!homeConfig && !privateConfig && hierarchy.length === 0) {
        throw new Error(
          `No ${CONFIG_FILENAMES.join(' or ')} found and no user configuration available for "${filePath}"`,
        );
      }
      const configRoot = hierarchy.at(-1)?.directory ?? this.workspaceRoot;
      const configs: LocatedConfig[] = [];
      const pluginNames = new Set<string>();
      const resolveDirs: string[] = [];
      const add = (
        config: VibeLintConfig,
        configDir: string,
        seen = new Set<string>(),
      ): Effect.Effect<void, ReviewFailure> =>
        Effect.gen({ self: this }, function* () {
          const copy = structuredClone(config);
          const presets: string[] = [];
          for (const ref of copy.extends ?? []) {
            if (!ref.startsWith('@')) {
              presets.push(ref);
              continue;
            }
            if (seen.has(ref)) throw new Error(`Circular vibe-lint rig reference: ${ref}`);
            const nextSeen = new Set(seen).add(ref);
            const rig = yield* this.#loadRig(ref, configDir);
            resolveDirs.push(rig.resolvedDir);
            yield* add(rig.config, rig.resolvedDir, nextSeen);
          }
          copy.extends = presets;
          for (const name of copy.plugins ?? []) pluginNames.add(name);
          configs.push({ config: copy, directory: configDir });
        });
      if (home) yield* add(home.config, this.options.path.dirname(home.filePath));
      if (shared) yield* add(shared.config, shared.directory);
      if (privateConfig) yield* add(privateConfig.config, this.options.path.dirname(privateConfig.filePath));
      for (const entry of hierarchy) {
        if (entry !== shared) yield* add(entry.config, entry.directory);
      }
      resolveDirs.push(configRoot, this.workspaceRoot);
      if (home) resolveDirs.push(this.options.path.dirname(home.filePath));
      const plugins = yield* reviewIO(() => this.#pluginResolver.resolve([...pluginNames], [...new Set(resolveDirs)]));
      return this.#configMerger.merge(configs, plugins, configRoot);
    });
  }

  #loadRig(ref: string, directory: string) {
    return Effect.gen({ self: this }, function* () {
      if (this.#pluginResolver.resolveConfig)
        return yield* reviewIO(() => this.#pluginResolver.resolveConfig!(ref, directory));
      return yield* new ReviewFailure({ message: 'Cannot resolve vibe-lint rig "' + ref + '" from ' + directory });
    });
  }

  #readFirst(filePaths: readonly string[]) {
    return Effect.gen({ self: this }, function* () {
      for (const filePath of filePaths) {
        const config = yield* this.#readConfig(filePath);
        if (config) return { config, filePath };
      }
      return undefined;
    });
  }

  #readConfig(filePath: string) {
    const prepare = this.prepareDocument;
    return Effect.gen({ self: this }, function* () {
      const cached = this.documents.get(filePath);
      if (cached) return yield* cached;
      const read = yield* Effect.cached(
        Effect.gen({ self: this }, function* () {
          if (!(yield* this.#exists(filePath))) return undefined;
          const text = getOrThrow(
            yield* reviewIO((signal) => this.fs.readTextFile(filePath, withAbortSignal(signal, BACKGROUND_CONTEXT))),
          );
          return prepare(text);
        }),
      );
      this.documents.set(filePath, read);
      return yield* read;
    });
  }

  #exists(target: string) {
    return reviewIO((signal) => this.fs.exists(target, withAbortSignal(signal, BACKGROUND_CONTEXT))).pipe(
      Effect.map((result) => getOrThrow(result)),
    );
  }

  private inside(target: string): boolean {
    const relative = this.options.path.relative(this.workspaceRoot, target);
    return (
      relative === '' ||
      (!relative.startsWith(`..${this.options.path.sep}`) &&
        relative !== '..' &&
        !this.options.path.isAbsolute(relative))
    );
  }
}
