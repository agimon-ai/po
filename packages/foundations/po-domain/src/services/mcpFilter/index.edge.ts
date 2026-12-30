import type { DomainMcpAllowlist } from '@agimon-ai/po-config/domains';
import { BACKGROUND_CONTEXT as io, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { JsonObject } from '../../types/resources';
import { CONFIG_ARGUMENT, PROXY_CONFIG_FILE, PROXY_SERVER_NAME, filterMcpServers, filterProxyConfig } from './core';

export {
  filterMcpServers,
  filterProxyConfig,
  mcpAllowlistOf,
  PROXY_SERVER_NAME,
  resolveMcpAllowlistAsync,
} from './core';

function proxyArgs(config: JsonObject) {
  const servers = (config.mcpServers ?? {}) as Record<string, JsonObject>;
  const proxy = servers[PROXY_SERVER_NAME];
  if (!proxy) return;
  const args = proxy.args;
  if (!Array.isArray(args) || !args.every((x) => typeof x === 'string')) throw new Error('Invalid MCP proxy arguments');
  const index = args.indexOf(CONFIG_ARGUMENT);
  if (
    index < 0 ||
    index !== args.lastIndexOf(CONFIG_ARGUMENT) ||
    !args[index + 1] ||
    args.some((x) => x.startsWith(CONFIG_ARGUMENT + '='))
  )
    throw new Error('Missing or ambiguous MCP proxy config');
  return { args, index: index + 1 };
}
export async function persistMcpConfig(
  sourceConfigPath: string,
  temporaryDirectory: string,
  targetDirectory: string,
  fs: FileSystem,
  path: Path.Path,
): Promise<string> {
  if (!fs) throw new Error('Tenant filesystem required');
  const config = JSON.parse(getOrThrow(await fs.readTextFile(sourceConfigPath, io))) as JsonObject;
  getOrThrow(await fs.createDir(targetDirectory, { recursive: true }, io));
  const proxy = proxyArgs(config);
  if (proxy && proxy.args[proxy.index] === path.join(temporaryDirectory, PROXY_CONFIG_FILE)) {
    const target = path.join(targetDirectory, PROXY_CONFIG_FILE);
    getOrThrow(await fs.writeFile(target, getOrThrow(await fs.readTextFile(proxy.args[proxy.index], io)), io));
    proxy.args[proxy.index] = target;
  }
  const target = path.join(targetDirectory, 'mcp.json');
  getOrThrow(await fs.writeFile(target, JSON.stringify(config), io));
  return target;
}
export async function applyMcpAllowlist(
  config: JsonObject,
  allowlist: DomainMcpAllowlist | undefined,
  repoRoot: string,
  temporaryDirectory: string,
  fs: FileSystem,
  path: Path.Path,
): Promise<JsonObject> {
  const filtered = structuredClone(filterMcpServers(config, allowlist?.servers));
  if (!allowlist?.proxy?.length) return filtered;
  const proxy = proxyArgs(filtered);
  if (!proxy) return filtered;
  if (!fs) throw new Error('Tenant filesystem required');
  const source = path.resolve(repoRoot, proxy.args[proxy.index]);
  if (!source.startsWith(path.normalize(repoRoot).replace(/\/$/u, '') + '/'))
    throw new Error('MCP proxy config escapes repository');
  const text = getOrThrow(await fs.readTextFile(source, io));
  const target = path.join(temporaryDirectory, PROXY_CONFIG_FILE);
  getOrThrow(await fs.writeFile(target, filterProxyConfig(text, allowlist.proxy), io));
  proxy.args[proxy.index] = target;
  return filtered;
}
