/**
 * Config File Finder Utility
 *
 * DESIGN PATTERNS:
 * - Utility function pattern for reusable logic
 * - Fail-fast pattern with early returns
 * - Environment variable configuration pattern
 *
 * CODING STANDARDS:
 * - Use asynchronous filesystem operations for config discovery
 * - Check PROJECT_PATH environment variable first
 * - Fall back to current working directory
 * - Support both .yaml and .json extensions
 * - Return null if no config file is found
 *
 * AVOID:
 * - Throwing errors (return null instead for optional config)
 * - Hardcoded file names without extension variants
 * - Ignoring environment variables
 */

import { type ProxyHostService, requireProxyHost } from '../host';

/**
 * Find MCP configuration file by checking PROJECT_PATH first, then cwd
 * Looks for both mcp-config.yaml and mcp-config.json
 *
 * @param host - Injected filesystem/path host service
 * @returns Absolute path to config file, or null if not found
 */
export async function findConfigFile(host?: ProxyHostService): Promise<string | null> {
  const { fs, path, process: proc } = requireProxyHost(host);
  const configFileNames = ['mcp-config.yaml', 'mcp-config.yml', 'mcp-config.json'];

  // Check PROJECT_PATH environment variable first
  const projectPath = proc.env.PROJECT_PATH;
  if (projectPath) {
    for (const fileName of configFileNames) {
      const configPath = path.resolve(projectPath, fileName);
      try {
        await fs.access(configPath);
        return configPath;
      } catch {
        continue;
      }
    }
  }

  // Walk current working directory, then up to 3 parent directories
  const MAX_PARENT_LEVELS = 3;
  let searchDir = proc.cwd();
  for (let level = 0; level <= MAX_PARENT_LEVELS; level++) {
    for (const fileName of configFileNames) {
      const configPath = path.join(searchDir, fileName);
      try {
        await fs.access(configPath);
        return configPath;
      } catch {
        continue;
      }
    }
    const parentDir = path.dirname(searchDir);
    if (parentDir === searchDir) break; // reached filesystem root
    searchDir = parentDir;
  }

  // No config file found
  return null;
}
