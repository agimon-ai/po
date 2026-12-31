import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PO_MODULE_LOADER_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { type Path, Schema } from 'effect';

import { vibeLintConfigSchema } from '../../schemas/vibeLint';
import type { IPluginResolver, VibeLintConfig, VibeLintPlugin } from '../../types/vibeLint';
import { parseYaml } from '../parseYaml';
import { runReview } from '../reviewLimiter';

const PLUGIN_PACKAGE_PREFIX = '@agimon-ai/vibe-lint-plugin-';

/** Node-only module resolution, scoped to the rule configuration rather than server cwd. Each resolver reads plugins from disk once. */
export class PluginResolver implements IPluginResolver {
  private readonly cache = new Map<string, VibeLintPlugin>();

  constructor(
    private readonly fs: FileSystem,
    private readonly path: Path.Path,
    private readonly moduleLoader: typeof PO_MODULE_LOADER_CONTRACT.Service,
    private readonly invocation?: typeof PoInvocation.Service,
  ) {}

  async resolve(pluginNames: string[], resolveDirs: string[] = []): Promise<VibeLintPlugin[]> {
    const plugins: VibeLintPlugin[] = [];
    for (const name of pluginNames) {
      const key = JSON.stringify([name, resolveDirs]);
      const cached = this.cache.get(key);
      if (cached) {
        plugins.push(cached);
        continue;
      }
      // Always own core's process-free checks, even if the standalone core package is installed.
      if (name === 'core' || name === `${PLUGIN_PACKAGE_PREFIX}core`) {
        const { createCorePlugin } = await import('../coreRules');
        // Another caller may have populated this resolver while the compiler loaded.
        const plugin = this.cache.get(key) ?? createCorePlugin(this.fs, this.path);
        this.cache.set(key, plugin);
        plugins.push(plugin);
        continue;
      }
      const packageName = name.startsWith('@') ? name : `${PLUGIN_PACKAGE_PREFIX}${name}`;
      let resolved = await this.resolveModule(packageName, resolveDirs);
      if (!resolved) {
        const installedDir = import.meta.dirname;
        resolved = await this.resolveModule(packageName, [installedDir]);
      }
      if (!resolved)
        throw new Error(`Failed to resolve plugin "${name}" from ${resolveDirs.join(', ')}. Is it installed?`);
      // Distinct search paths can resolve to the same module. Reload it once per resolver generation.
      const moduleKey = JSON.stringify([name, resolved]);
      const plugin = this.cache.get(moduleKey) ?? (await this.loadFresh(resolved, name));
      this.cache.set(moduleKey, plugin);
      this.cache.set(key, plugin);
      plugins.push(plugin);
    }
    return plugins;
  }

  async resolveConfig(ref: string, resolveFrom: string): Promise<{ config: VibeLintConfig; resolvedDir: string }> {
    const resolved = await this.resolveModule(ref, [resolveFrom]);
    if (!resolved) {
      throw new Error(`Cannot resolve vibe-lint rig "${ref}" from ${resolveFrom}`);
    }
    const text = getOrThrow(await this.fs.readTextFile(resolved, BACKGROUND_CONTEXT));
    return {
      config: Schema.decodeUnknownSync(vibeLintConfigSchema)(parseYaml(text)),
      resolvedDir: this.path.dirname(resolved),
    };
  }

  /**
   * Drops the plugin's directory from the require cache before loading, so a new resolver sees rebuilt rules.
   * ponytail: CJS builds reload fully; an ESM plugin's own imports stay cached until the server restarts,
   * because Node never evicts ESM modules.
   */
  private async loadFresh(resolved: string, name: string): Promise<VibeLintPlugin> {
    const parent = await runReview(this.path.toFileUrl(resolved), this.invocation);
    return this.moduleLoader.createRequire(parent)(resolved, (exports) => this.validatePlugin(exports, name), {
      fresh: true,
    });
  }

  private async resolveModule(name: string, directories: string[]): Promise<string | undefined> {
    for (const directory of directories) {
      const parent = await runReview(this.path.toFileUrl(this.path.join(directory, 'noop.js')), this.invocation);
      try {
        return this.moduleLoader.resolve(name, parent);
      } catch (error) {
        // An installed package that does not export the subpath (e.g. an unknown rig config) is also absent.
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
      }
    }
    return undefined;
  }

  private validatePlugin(moduleValue: unknown, name: string): VibeLintPlugin {
    let value = moduleValue;
    const seen = new Set<unknown>();
    while (value !== null && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      const next = (value as Record<string, unknown>).default;
      if (next === undefined) break;
      value = next;
    }
    if (!value || typeof value !== 'object' || !('rules' in value) || !value.rules || typeof value.rules !== 'object') {
      throw new Error(`Plugin "${name}" does not export a valid rules record`);
    }
    const plugin = value as VibeLintPlugin;
    return { ...plugin, name: typeof plugin.name === 'string' && plugin.name ? plugin.name : name };
  }
}
