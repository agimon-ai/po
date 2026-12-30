import type { DomainMcpAllowlist } from '@agimon-ai/po-config/domains';
import { BACKGROUND_CONTEXT as io, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { JsonObject } from '../../types/resources';
import { CONFIG_ARGUMENT, filterMcpServers, filterProxyConfig, PROXY_CONFIG_FILE, PROXY_SERVER_NAME } from './core';

export {
  filterMcpServers,
  filterProxyConfig,
  mcpAllowlistOf,
  PROXY_SERVER_NAME,
  resolveMcpAllowlistAsync,
} from './core';

async function writePrivateText(fileSystem: FileSystem, targetPath: string, content: string): Promise<void> {
  if (fileSystem.writeFileWithOptions) {
    getOrThrow(await fileSystem.writeFileWithOptions(targetPath, content, { mode: 0o600 }, io));
    return;
  }
  getOrThrow(await fileSystem.writeFile(targetPath, content, io));
  if (fileSystem.setMode) {
    getOrThrow(await fileSystem.setMode(targetPath, 0o600, io));
  }
}

async function copyFileIfPresent(fileSystem: FileSystem, source: string, target: string): Promise<boolean> {
  if (fileSystem.copyFile) {
    const copied = await fileSystem.copyFile(source, target, undefined, io);
    if (copied.ok) return true;
    if (copied.error.code === 'not_found') return false;
    getOrThrow(copied);
    return false;
  }
  const content = await fileSystem.readBinaryFile(source, io);
  if (!content.ok) {
    if (content.error.code === 'not_found') return false;
    getOrThrow(content);
    return false;
  }
  getOrThrow(await fileSystem.writeFile(target, content.value, io));
  return true;
}

/**
 * Copies a generated MCP config out of the run directory so another frontend
 * can use it, keeping the proxy's --config pointing at the copy.
 *
 * The run directory is deleted when the harness exits, so emitting for
 * claude.sh or codex.sh has to relocate both files together.
 */
export async function persistMcpConfig(
  sourceConfigPath: string,
  temporaryDirectory: string,
  targetDirectory: string,
  path: Path.Path,
  fileSystem: FileSystem,
): Promise<string> {
  getOrThrow(await fileSystem.createDir(targetDirectory, { recursive: true }, io));
  const config = JSON.parse(getOrThrow(await fileSystem.readTextFile(sourceConfigPath, io))) as JsonObject;
  const servers = (config.mcpServers ?? {}) as Record<string, JsonObject>;
  const proxy = servers[PROXY_SERVER_NAME];
  const generatedProxyConfig = path.join(temporaryDirectory, PROXY_CONFIG_FILE);

  if (proxy) {
    const args = [...((proxy.args ?? []) as string[])];
    const configIndex = args.indexOf(CONFIG_ARGUMENT);
    if (configIndex !== -1) {
      const targetProxyConfig = path.join(targetDirectory, PROXY_CONFIG_FILE);
      if (await copyFileIfPresent(fileSystem, generatedProxyConfig, targetProxyConfig)) {
        args[configIndex + 1] = targetProxyConfig;
        servers[PROXY_SERVER_NAME] = { ...proxy, args };
      }
    }
  }

  const targetPath = path.join(targetDirectory, 'mcp.json');
  await writePrivateText(fileSystem, targetPath, `${JSON.stringify({ ...config, mcpServers: servers }, null, 2)}\n`);
  return targetPath;
}

/**
 * Applies the allowlist to a merged MCP config, writing a filtered proxy config
 * into the run directory and repointing the proxy at it when needed.
 */
export async function applyMcpAllowlist(
  config: JsonObject,
  allowlist: DomainMcpAllowlist | undefined,
  repoRoot: string,
  temporaryDirectory: string,
  path: Path.Path,
  fileSystem: FileSystem,
): Promise<JsonObject> {
  if (!allowlist) return config;
  const filtered = filterMcpServers(config, allowlist.servers);
  const servers = (filtered.mcpServers ?? {}) as Record<string, JsonObject>;
  const proxy = servers[PROXY_SERVER_NAME];
  if (!proxy || !allowlist.proxy || allowlist.proxy.length === 0) return filtered;

  const args = [...((proxy.args ?? []) as string[])];
  const configIndex = args.indexOf(CONFIG_ARGUMENT);
  if (configIndex === -1 || !args[configIndex + 1]) return filtered;

  const sourcePath = path.resolve(repoRoot, args[configIndex + 1]);
  const sourceResult = await fileSystem.readTextFile(sourcePath, io);
  if (!sourceResult.ok) {
    if (sourceResult.error.code === 'not_found') return filtered;
    getOrThrow(sourceResult);
    return filtered;
  }
  const targetPath = path.join(temporaryDirectory, PROXY_CONFIG_FILE);
  await writePrivateText(fileSystem, targetPath, filterProxyConfig(sourceResult.value, allowlist.proxy));
  args[configIndex + 1] = targetPath;
  return { ...filtered, mcpServers: { ...servers, [PROXY_SERVER_NAME]: { ...proxy, args } } };
}
