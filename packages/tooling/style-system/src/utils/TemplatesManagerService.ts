import { requireStyleSystemHost, requireStyleSystemProcess, type StyleSystemHost } from '../services/host';
import { pathExists } from './fsHelpers';

export interface ToolkitConfig {
  version?: string;
  templatesPath?: string;
  projectType?: 'monolith' | 'monorepo';
  sourceTemplate?: string;
  [key: string]: unknown;
}

export class TemplatesManagerService {
  private static TOOLKIT_FOLDER = '.toolkit';
  private static SETTINGS_FILE = 'settings.yaml';
  private static SETTINGS_LOCAL_FILE = 'settings.local.yaml';
  private static TOOLKIT_CONFIG_FILE = 'toolkit.yaml';

  private static deepMerge(base: Record<string, unknown>, local: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = { ...base };
    for (const [key, localValue] of Object.entries(local)) {
      const baseValue = result[key];
      if (
        localValue !== null &&
        typeof localValue === 'object' &&
        !Array.isArray(localValue) &&
        baseValue !== null &&
        typeof baseValue === 'object' &&
        !Array.isArray(baseValue)
      ) {
        result[key] = TemplatesManagerService.deepMerge(
          baseValue as Record<string, unknown>,
          localValue as Record<string, unknown>,
        );
      } else {
        result[key] = localValue;
      }
    }
    return result;
  }

  private static mergeToolkitConfigs(base: ToolkitConfig, local: ToolkitConfig): ToolkitConfig {
    return TemplatesManagerService.deepMerge(
      base as unknown as Record<string, unknown>,
      local as unknown as Record<string, unknown>,
    ) as ToolkitConfig;
  }

  private static async findWorkspaceRoot(startPath?: string, host?: StyleSystemHost): Promise<string> {
    const resolvedHost = requireStyleSystemHost(host, 'TemplatesManagerService');
    const { fs, path } = resolvedHost;
    const cwd = () => requireStyleSystemProcess(resolvedHost, 'TemplatesManagerService').cwd();
    let currentPath = path.resolve(startPath ?? cwd());
    const rootPath = path.parse(currentPath).root;

    while (true) {
      const gitPath = path.join(currentPath, '.git');
      if (await pathExists(gitPath, fs)) {
        return currentPath;
      }
      if (currentPath === rootPath) {
        return cwd();
      }
      currentPath = path.dirname(currentPath);
    }
  }

  static async readToolkitConfig(startPath?: string, host?: StyleSystemHost): Promise<ToolkitConfig | null> {
    const resolvedHost = requireStyleSystemHost(host, 'TemplatesManagerService');
    const { fs, path } = resolvedHost;
    const workspaceRoot = await TemplatesManagerService.findWorkspaceRoot(startPath, resolvedHost);
    const { parseYaml } = await import('./parseYaml');
    const toolkitFolder = path.join(workspaceRoot, TemplatesManagerService.TOOLKIT_FOLDER);
    const settingsPath = path.join(toolkitFolder, TemplatesManagerService.SETTINGS_FILE);
    const settingsLocalPath = path.join(toolkitFolder, TemplatesManagerService.SETTINGS_LOCAL_FILE);

    if (await pathExists(settingsPath, fs)) {
      const baseContent = await fs.readFile(settingsPath, 'utf-8');
      const base = parseYaml(baseContent) as ToolkitConfig;

      if (await pathExists(settingsLocalPath, fs)) {
        const localContent = await fs.readFile(settingsLocalPath, 'utf-8');
        const local = parseYaml(localContent) as ToolkitConfig;
        return TemplatesManagerService.mergeToolkitConfigs(base, local);
      }

      return base;
    }

    const legacyConfigPath = path.join(workspaceRoot, TemplatesManagerService.TOOLKIT_CONFIG_FILE);
    if (!(await pathExists(legacyConfigPath, fs))) {
      return null;
    }

    const content = await fs.readFile(legacyConfigPath, 'utf-8');
    return parseYaml(content) as ToolkitConfig;
  }

  static async getWorkspaceRoot(startPath?: string, host?: StyleSystemHost): Promise<string> {
    return TemplatesManagerService.findWorkspaceRoot(startPath, host);
  }
}
