/**
 * Loads and resolves `style-system.config.yaml` from the workspace root and from
 * individual projects.
 *
 * Discovery resolves exactly two paths and never walks parent directories: every
 * caller already knows which project it is asking about, and a walk would make
 * "a config was found" stop meaning "this directory is a configured project",
 * which is the signal `hasProjectConfig` exists to provide.
 */

import { requireStyleSystemHost, type StyleSystemHost, type StyleSystemPathService } from '../services/host';
import { parseYaml } from '../utils/parseYaml';
import { log } from '../utils/log';
import { TemplatesManagerService } from '../utils/TemplatesManagerService';
import { finalizeDesignSystemConfig, flattenPresetChain, mergeDesignSystemFields } from './mergeDesignSystemFields';
import { parseOrThrow, styleSystemProjectConfigSchema, styleSystemRootConfigSchema } from './schema';
import { readExpoColorScheme } from './themePath';
import {
  DEFAULT_SHARED_COMPONENT_TAGS,
  type DesignSystemFields,
  NATIVE_BUNDLER_ID,
  type ResolvedDesignSystemConfig,
  STYLE_SYSTEM_CONFIG_FILE,
  type StyleSystemRootConfig,
} from './types';

const UTF8_ENCODING = 'utf-8';

/** Used when no workspace root config exists, so the package stays usable standalone. */
const EMPTY_ROOT_CONFIG: StyleSystemRootConfig = {
  root: true,
  sharedComponentTags: DEFAULT_SHARED_COMPONENT_TAGS,
  defaults: { type: 'tailwind' },
  presets: {},
};

function isNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** Hosts can bind these metadata reads to their admitted filesystem. */
interface ProjectFiles {
  realpath(file: string): Promise<string>;
  readFile(file: string, encoding: 'utf-8'): Promise<string>;
  readdir(directory: string): Promise<string[]>;
}
function inside(root: string, file: string, path: StyleSystemPathService) {
  const relative = path.relative(root, file);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('Path escapes workspace: ' + file);
}

export class StyleSystemConfigLoader {
  /**
   * Promises rather than values, so concurrent resolves de-duplicate. Several
   * callers hit config from inside Promise.all/allSettled.
   */
  private readonly rootPromises = new Map<string, Promise<StyleSystemRootConfig>>();
  private readonly projectCache = new Map<string, Promise<ResolvedDesignSystemConfig>>();

  constructor(
    readonly workspaceRoot?: string,
    private readonly files?: ProjectFiles,
    readonly host?: StyleSystemHost,
  ) {}

  private requireHost(): StyleSystemHost {
    return requireStyleSystemHost(this.host, 'StyleSystemConfigLoader');
  }

  private get projectFiles(): ProjectFiles {
    return this.files ?? this.requireHost().fs;
  }

  /** Drop all cached config state. */
  invalidate(): void {
    this.rootPromises.clear();
    this.projectCache.clear();
  }

  /** Load and cache the workspace root config. */
  async loadRoot(workspaceRoot?: string): Promise<StyleSystemRootConfig> {
    workspaceRoot ??=
      this.workspaceRoot ?? (await TemplatesManagerService.getWorkspaceRoot(undefined, this.requireHost()));
    let pending = this.rootPromises.get(workspaceRoot);
    if (!pending) {
      pending = this.readRoot(workspaceRoot);
      this.rootPromises.set(workspaceRoot, pending);
    }
    try {
      return await pending;
    } catch (error) {
      if (this.rootPromises.get(workspaceRoot) === pending) this.rootPromises.delete(workspaceRoot);
      throw error;
    }
  }

  /** Resolve the merged configuration for a project. */
  async resolveProject(appPath: string): Promise<ResolvedDesignSystemConfig> {
    if (!appPath || typeof appPath !== 'string') {
      throw new Error('appPath is required and must be a non-empty string');
    }

    const host = this.requireHost();
    const { path } = host;
    const resolvedAppPath = path.isAbsolute(appPath)
      ? path.normalize(appPath)
      : path.join(this.workspaceRoot ?? (await TemplatesManagerService.getWorkspaceRoot(undefined, host)), appPath);
    const workspaceRoot = this.workspaceRoot ?? (await TemplatesManagerService.getWorkspaceRoot(resolvedAppPath, host));

    const cached = this.projectCache.get(resolvedAppPath);
    if (cached) {
      return cached;
    }

    const pending = this.readProject(resolvedAppPath, workspaceRoot);
    this.projectCache.set(resolvedAppPath, pending);

    try {
      return await pending;
    } catch (error) {
      // Do not cache failures; a config can be fixed without restarting the process.
      this.projectCache.delete(resolvedAppPath);
      throw error;
    }
  }

  private async readRoot(workspaceRoot: string): Promise<StyleSystemRootConfig> {
    const { path } = this.requireHost();
    const configPath = path.join(workspaceRoot, STYLE_SYSTEM_CONFIG_FILE);

    let content: string;
    try {
      content = await this.projectFiles.readFile(configPath, UTF8_ENCODING);
    } catch (error) {
      if (isNotFound(error)) {
        log.warn(`[Config] No ${STYLE_SYSTEM_CONFIG_FILE} at workspace root ${workspaceRoot}, using built-in defaults`);
        return EMPTY_ROOT_CONFIG;
      }
      throw new Error(`Failed to read ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const parsed = parseOrThrow(styleSystemRootConfigSchema, parseYaml(content), configPath);
    log.debug(`[Config] Loaded workspace style-system config from ${configPath}`);
    return parsed;
  }

  private async readProject(resolvedAppPath: string, workspaceRoot: string): Promise<ResolvedDesignSystemConfig> {
    const { fs, path } = this.requireHost();
    const stats = await fs.stat(resolvedAppPath).catch(() => null);
    if (!stats?.isDirectory()) {
      throw new Error(`Project directory not found: ${resolvedAppPath}`);
    }

    const rootConfig = await this.loadRoot(workspaceRoot);
    const projectConfigPath = path.join(resolvedAppPath, STYLE_SYSTEM_CONFIG_FILE);
    const projectName = path.basename(resolvedAppPath);

    let rawProjectConfig: string | null = null;
    try {
      rawProjectConfig = await this.projectFiles.readFile(projectConfigPath, UTF8_ENCODING);
    } catch (error) {
      if (!isNotFound(error)) {
        throw new Error(
          `Failed to read ${projectConfigPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const layers: DesignSystemFields[] = [rootConfig.defaults ?? {}];
    const appliedPresets: string[] = [];

    if (rawProjectConfig === null) {
      log.debug(`[Config] No ${STYLE_SYSTEM_CONFIG_FILE} for ${projectName}, using workspace defaults`);
      return this.finalize(workspaceRoot, layers, appliedPresets, resolvedAppPath, projectName, false, undefined);
    }

    const projectConfig = parseOrThrow(styleSystemProjectConfigSchema, parseYaml(rawProjectConfig), projectConfigPath);

    const { extends: presetRefs, ...projectFields } = projectConfig;
    const presetNames = presetRefs === undefined ? [] : Array.isArray(presetRefs) ? presetRefs : [presetRefs];
    const seen = new Set<string>();
    for (const presetName of presetNames) {
      flattenPresetChain(presetName, rootConfig.presets ?? {}, layers, seen, appliedPresets);
    }
    layers.push(projectFields);

    log.debug(`[Config] Loaded style-system config for ${projectName}`);
    return this.finalize(workspaceRoot, layers, appliedPresets, resolvedAppPath, projectName, true, projectConfigPath);
  }

  private async projectRole(
    root: string,
    directory: string,
    fields: DesignSystemFields,
    presets: readonly string[],
  ): Promise<ResolvedDesignSystemConfig['effectiveRole']> {
    const { path } = this.requireHost();
    const files = this.projectFiles;
    const canonicalRoot = await files.realpath(root);
    const confined = async (file: string) => {
      inside(root, file, path);
      const canonical = await files.realpath(file);
      inside(canonicalRoot, canonical, path);
      return canonical;
    };
    for (const document of fields.subsystem?.principleDocuments ?? []) await confined(path.resolve(root, document));
    if (fields.nativeStoryHost) await confined(path.resolve(root, fields.nativeStoryHost));
    if (fields.role) return fields.role;
    const entries = await files.readdir(await confined(directory));
    const metadata = async (name: string) => {
      if (!entries.includes(name)) return undefined;
      const content = await files.readFile(await confined(path.join(directory, name)), UTF8_ENCODING);
      try {
        return JSON.parse(content) as { projectType?: string; dependencies?: Record<string, unknown> } | null;
      } catch {
        return undefined;
      }
    };
    const type = (await metadata('project.json'))?.projectType;
    if (type === 'application') return 'host';
    if (type === 'library' || type === 'package') return 'library';
    if (presets.some((name) => /-(package|components|ui|library|plugin)$/u.test(name))) return 'library';
    if (entries.some((name) => name === 'app.json' || name.startsWith('app.config.') || name === 'index.html'))
      return 'host';
    if (
      fields.bundler === NATIVE_BUNDLER_ID &&
      typeof (await metadata('package.json'))?.dependencies?.expo === 'string'
    )
      return 'host';
    return 'unresolved';
  }

  private async finalize(
    workspaceRoot: string,
    layers: DesignSystemFields[],
    appliedPresets: string[],
    resolvedAppPath: string,
    projectName: string,
    hasProjectConfig: boolean,
    projectConfigPath: string | undefined,
  ): Promise<ResolvedDesignSystemConfig> {
    const merged = mergeDesignSystemFields(layers);

    // Last-resort Expo fallback. Strictly below every configured layer so an
    // explicit colorScheme always wins, and gated on the native bundler so web
    // projects do not pay for a poed app.json read.
    if (!merged.colorScheme && merged.bundler === NATIVE_BUNDLER_ID) {
      const expoColorScheme = await readExpoColorScheme(resolvedAppPath, this.requireHost());
      if (expoColorScheme) {
        merged.colorScheme = expoColorScheme;
      }
    }

    return {
      effectiveRole: await this.projectRole(workspaceRoot, resolvedAppPath, merged, appliedPresets),
      config: finalizeDesignSystemConfig(merged, projectName),
      hasProjectConfig,
      projectConfigPath,
      appliedPresets,
    };
  }
}
