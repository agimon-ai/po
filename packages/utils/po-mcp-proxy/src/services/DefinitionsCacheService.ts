/**
 * DefinitionsCacheService
 *
 * Provides shared discovery, caching, and serialization for startup-time MCP
 * capability metadata. This avoids repeated remote enumeration during
 * mcp-serve startup and describe_tools generation.
 */

import { METHOD_NOT_FOUND, ProtocolError } from '@modelcontextprotocol/server';

import { LOG_PREFIX_CAPABILITY_DISCOVERY, LOG_PREFIX_SKILL_DETECTION } from '../constants';
import { DefinitionsCacheVersionError } from '../dataTypes/DefinitionsCacheVersionError';
import { type ProxyHostService, requireProxyHost } from '../host';
import type {
  CachedCapabilityDiscoveryResult,
  CachedFileSkillInfo,
  CachedPromptSkillInfo,
  CachedServerDefinition,
  DefinitionsCacheFile,
  McpPromptInfo,
  McpResourceInfo,
  PromptSkillConfig,
  Skill,
} from '../types';
import { extractSkillFrontMatter } from '../utils';
import { parseYaml } from '../utils/parseYaml';
import type { McpClientManagerService } from './McpClientManagerService';
import type { SkillService } from './SkillService';

/** Maximum number of prompts to auto-detect as skills per server */
const MAX_AUTO_DETECT_PROMPTS = 50;

import type { LoggerLike } from './logger';

interface DefinitionsCacheServiceOptions {
  cacheData?: DefinitionsCacheFile;
}

interface PromptSkillMatch {
  serverName: string;
  promptName: string;
  skill: PromptSkillConfig;
  autoDetected?: boolean;
}

interface CollectOptions {
  serverId?: string;
  configPath?: string;
  configHash?: string;
  oneMcpVersion?: string;
  serverNames?: readonly string[];
}

export type DefinitionsCacheInspection =
  | { state: 'absent'; cachePath: string }
  | {
      state: 'invalid';
      cachePath: string;
      reason: 'unreadable' | 'metadata_mismatch' | 'incompatible_schema';
      error?: string;
    }
  | { state: 'usable'; cachePath: string; cache: DefinitionsCacheFile };

interface OptionalCapabilityResult<T> extends CachedCapabilityDiscoveryResult {
  items: T[];
}

function isYamlPath(filePath: string): boolean {
  return filePath.endsWith('.yaml') || filePath.endsWith('.yml');
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMethodNotFoundError(error: unknown): boolean {
  if (error instanceof ProtocolError) {
    return error.code === METHOD_NOT_FOUND;
  }

  return typeof error === 'object' && error !== null && 'code' in error && error.code === METHOD_NOT_FOUND;
}

function sanitizeConfigPathForFilename(configFilePath: string, host: ProxyHostService): string {
  const absoluteConfigPath = host.path.resolve(configFilePath);
  const normalizedPath =
    absoluteConfigPath.length >= 2 &&
    absoluteConfigPath[1] === ':' &&
    ((absoluteConfigPath[0] >= 'A' && absoluteConfigPath[0] <= 'Z') ||
      (absoluteConfigPath[0] >= 'a' && absoluteConfigPath[0] <= 'z'))
      ? `${absoluteConfigPath[0].toLowerCase()}${absoluteConfigPath.slice(1)}`
      : absoluteConfigPath;

  let result = '';
  let previousWasUnderscore = false;

  for (const char of normalizedPath) {
    const isSafeCharacter =
      (char >= 'a' && char <= 'z') ||
      (char >= 'A' && char <= 'Z') ||
      (char >= '0' && char <= '9') ||
      char === '.' ||
      char === '_' ||
      char === '-';

    if (isSafeCharacter) {
      result += char;
      previousWasUnderscore = false;
      continue;
    }

    if (!previousWasUnderscore) {
      result += '_';
      previousWasUnderscore = true;
    }
  }

  let start = 0;
  let end = result.length;

  while (start < end && result[start] === '_') {
    start += 1;
  }

  while (end > start && result[end - 1] === '_') {
    end -= 1;
  }

  return result.slice(start, end);
}

function cloneCache(cache: DefinitionsCacheFile): DefinitionsCacheFile {
  return {
    ...cache,
    failures: [...(cache.failures ?? [])],
    skills: (cache.skills ?? []).map((skill) => ({ ...skill })),
    servers: Object.fromEntries(
      Object.entries(cache.servers).map(([serverName, server]) => [
        serverName,
        {
          ...server,
          tools: (server.tools ?? []).map((tool) => ({ ...tool })),
          resources: (server.resources ?? []).map((resource) => ({ ...resource })),
          prompts: (server.prompts ?? []).map((prompt) => ({
            ...prompt,
            arguments: prompt.arguments?.map((arg) => ({ ...arg })),
          })),
          promptSkills: (server.promptSkills ?? []).map((promptSkill) => ({
            ...promptSkill,
            skill: { ...promptSkill.skill },
          })),
          capabilityDiscovery: server.capabilityDiscovery
            ? {
                resources: { ...server.capabilityDiscovery.resources },
                prompts: { ...server.capabilityDiscovery.prompts },
              }
            : undefined,
        },
      ]),
    ),
  };
}

export class DefinitionsCacheService {
  private clientManager: McpClientManagerService;
  private skillService?: SkillService;
  private cacheData?: DefinitionsCacheFile;
  private liveDefinitionsPromise: Promise<DefinitionsCacheFile> | null = null;
  private mergedDefinitionsPromise: Promise<DefinitionsCacheFile> | null = null;
  private logger: LoggerLike;

  constructor(
    clientManager: McpClientManagerService,
    skillService?: SkillService,
    options?: DefinitionsCacheServiceOptions,
    logger: LoggerLike = console,
  ) {
    this.clientManager = clientManager;
    this.skillService = skillService;
    this.cacheData =
      options?.cacheData && DefinitionsCacheService.isCacheValid(options.cacheData, {}) ? options.cacheData : undefined;
    this.logger = logger;
  }

  static async readFromFile(filePath: string, host?: ProxyHostService): Promise<DefinitionsCacheFile> {
    const content = await requireProxyHost(host).fs.readFile(filePath, 'utf-8');
    const parsed = isYamlPath(filePath) ? parseYaml(content) : JSON.parse(content);

    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Definitions cache must be an object');
    }

    const cache = parsed as DefinitionsCacheFile;
    if (cache.version !== 2) {
      throw new DefinitionsCacheVersionError();
    }
    if (!cache.servers || typeof cache.servers !== 'object' || Array.isArray(cache.servers)) {
      throw new Error('Definitions cache is missing required fields');
    }

    return {
      ...cache,
      failures: Array.isArray(cache.failures) ? cache.failures : [],
      skills: Array.isArray(cache.skills) ? cache.skills : [],
      servers: Object.fromEntries(
        Object.entries(cache.servers).map(([serverName, server]) => [
          serverName,
          {
            ...server,
            tools: Array.isArray(server.tools) ? server.tools : [],
            resources: Array.isArray(server.resources) ? server.resources : [],
            prompts: Array.isArray(server.prompts) ? server.prompts : [],
            promptSkills: Array.isArray(server.promptSkills) ? server.promptSkills : [],
          },
        ]),
      ),
    };
  }

  static async inspectFile(
    filePath: string,
    options: { configHash?: string; oneMcpVersion?: string },
    host?: ProxyHostService,
  ): Promise<DefinitionsCacheInspection> {
    try {
      const cache = await DefinitionsCacheService.readFromFile(filePath, host);
      if (!DefinitionsCacheService.isCacheValid(cache, options)) {
        return {
          state: 'invalid',
          cachePath: filePath,
          reason: 'metadata_mismatch',
        };
      }

      return { state: 'usable', cachePath: filePath, cache };
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') {
        return { state: 'absent', cachePath: filePath };
      }
      if (error instanceof DefinitionsCacheVersionError) {
        return { state: 'invalid', cachePath: filePath, reason: 'incompatible_schema' };
      }

      return {
        state: 'invalid',
        cachePath: filePath,
        reason: 'unreadable',
        error: toErrorMessage(error),
      };
    }
  }

  static async writeToFile(filePath: string, cache: DefinitionsCacheFile, host?: ProxyHostService): Promise<void> {
    const resolvedHost = requireProxyHost(host);
    const serialized = JSON.stringify(cache, null, 2);
    await resolvedHost.fs.mkdir(resolvedHost.path.dirname(filePath), { recursive: true });
    await resolvedHost.fs.writeFile(filePath, serialized, 'utf-8');
  }

  /**
   * Resolve the on-disk cache path for a configuration.
   *
   * With layered sources the cache key must cover the whole ordered list: two runs that
   * share a first layer but differ in later ones describe different tool catalogs, and
   * keying on one path alone would serve a stale catalog to the second run. The leading
   * path is kept in the filename for recognisability and a digest disambiguates the rest.
   * @param configFilePath - Single config path, or the ordered list of config layers
   * @returns Absolute path to the definitions cache file
   */
  static getDefaultCachePath(configFilePath: string | string[], host?: ProxyHostService): string {
    const resolvedHost = requireProxyHost(host);
    const configPaths = Array.isArray(configFilePath) ? configFilePath : [configFilePath];
    if (configPaths.length === 0) {
      throw new Error('getDefaultCachePath requires at least one config path');
    }

    const sanitizedPath = sanitizeConfigPathForFilename(configPaths[0], resolvedHost);
    if (configPaths.length === 1) {
      return resolvedHost.path.join(
        resolvedHost.homeDirectory(),
        '.mcp-proxy',
        `${sanitizedPath}.definitions-cache.json`,
      );
    }

    const layersDigest = resolvedHost.crypto
      .sha256Hex(configPaths.map((configPath) => resolvedHost.path.resolve(configPath)).join('\0'))
      .slice(0, 12);

    return resolvedHost.path.join(
      resolvedHost.homeDirectory(),
      '.mcp-proxy',
      `${sanitizedPath}.${layersDigest}.definitions-cache.json`,
    );
  }

  static generateConfigHash(config: unknown, host?: ProxyHostService): string {
    return requireProxyHost(host).crypto.sha256Hex(JSON.stringify(config));
  }

  static isCacheValid(cache: DefinitionsCacheFile, options: { configHash?: string; oneMcpVersion?: string }): boolean {
    if (cache.version !== 2) {
      return false;
    }
    if (options.configHash && cache.configHash !== options.configHash) {
      return false;
    }
    if (options.oneMcpVersion && cache.oneMcpVersion !== options.oneMcpVersion) {
      return false;
    }
    return true;
  }

  static async clearFile(filePath: string, host?: ProxyHostService): Promise<void> {
    await requireProxyHost(host).fs.rm(filePath, { force: true });
  }

  clearLiveCache(): void {
    this.liveDefinitionsPromise = null;
    this.mergedDefinitionsPromise = null;
  }

  setCacheData(cacheData?: DefinitionsCacheFile): void {
    this.cacheData = cacheData && DefinitionsCacheService.isCacheValid(cacheData, {}) ? cacheData : undefined;
    this.mergedDefinitionsPromise = null;
  }

  async collectForCache(options?: CollectOptions): Promise<DefinitionsCacheFile> {
    const liveDefinitions = await this.collectLiveDefinitions(options);
    this.setCacheData(liveDefinitions);
    this.liveDefinitionsPromise = Promise.resolve(cloneCache(liveDefinitions));
    return cloneCache(liveDefinitions);
  }

  logCapabilitySummary(cache: DefinitionsCacheFile, source: 'cache' | 'live'): void {
    const servers = Object.values(cache.servers).map((server) => ({
      serverName: server.serverName,
      tools: server.tools.length,
      resources: {
        state: server.capabilityDiscovery?.resources.state ?? 'unknown',
        count: server.resources.length,
        error: server.capabilityDiscovery?.resources.error,
      },
      prompts: {
        state: server.capabilityDiscovery?.prompts.state ?? 'unknown',
        count: server.prompts.length,
        error: server.capabilityDiscovery?.prompts.error,
      },
    }));
    const degraded = servers.some(
      (server) => server.resources.state === 'degraded' || server.prompts.state === 'degraded',
    );
    const data = {
      source,
      servers,
      failures: cache.failures,
      degraded: degraded || cache.failures.length > 0,
    };

    if (data.degraded) {
      this.logger.warn(`${LOG_PREFIX_CAPABILITY_DISCOVERY} MCP server capability summary`, data);
    } else {
      this.logger.debug(`${LOG_PREFIX_CAPABILITY_DISCOVERY} MCP server capability summary`, data);
    }
  }

  async getDefinitions(): Promise<DefinitionsCacheFile> {
    if (this.mergedDefinitionsPromise) {
      return this.mergedDefinitionsPromise;
    }

    this.mergedDefinitionsPromise = (async () => {
      const clients = this.clientManager.getAllClients();

      if (!this.cacheData) {
        return this.getLiveDefinitions();
      }

      const missingServers = clients
        .map((client) => client.serverName)
        .filter((serverName) => !this.cacheData?.servers[serverName]);

      if (missingServers.length === 0) {
        return cloneCache(this.cacheData);
      }

      const liveDefinitions = await this.getLiveDefinitions();
      const merged = cloneCache(this.cacheData);
      for (const serverName of missingServers) {
        const serverDefinition = liveDefinitions.servers[serverName];
        if (serverDefinition) {
          merged.servers[serverName] = serverDefinition;
        }
      }

      const failureMap = new Map<string, string>();
      for (const failure of [...merged.failures, ...liveDefinitions.failures]) {
        failureMap.set(failure.serverName, failure.error);
      }
      merged.failures = Array.from(failureMap.entries()).map(([serverName, error]) => ({
        serverName,
        error,
      }));

      if (merged.skills.length === 0 && liveDefinitions.skills.length > 0) {
        merged.skills = liveDefinitions.skills.map((skill) => ({ ...skill }));
      }

      return merged;
    })();

    return this.mergedDefinitionsPromise;
  }

  async getServerDefinitions(): Promise<CachedServerDefinition[]> {
    const definitions = await this.getDefinitions();
    const serverOrder = this.clientManager.getKnownServerNames();

    if (serverOrder.length === 0) {
      return Object.values(definitions.servers);
    }

    return serverOrder
      .map((serverName) => definitions.servers[serverName])
      .filter((server): server is CachedServerDefinition => server !== undefined);
  }

  async getServersForTool(toolName: string): Promise<string[]> {
    const serverDefinitions = await this.getServerDefinitions();
    return serverDefinitions
      .filter((serverDefinition) => serverDefinition.tools.some((tool) => tool.name === toolName))
      .map((serverDefinition) => serverDefinition.serverName);
  }

  async getToolSchema(serverName: string, toolName: string): Promise<Record<string, unknown> | undefined> {
    const definitions = await this.getDefinitions();
    const server = definitions.servers[serverName];
    return server?.tools.find((t) => t.name === toolName)?.inputSchema as Record<string, unknown> | undefined;
  }

  async getServersForResource(uri: string): Promise<string[]> {
    const serverDefinitions = await this.getServerDefinitions();
    return serverDefinitions
      .filter((serverDefinition) => serverDefinition.resources.some((resource) => resource.uri === uri))
      .map((serverDefinition) => serverDefinition.serverName);
  }

  async getPromptSkillByName(skillName: string): Promise<PromptSkillMatch | undefined> {
    const definitions = await this.getDefinitions();

    for (const [serverName, server] of Object.entries(definitions.servers)) {
      for (const promptSkill of server.promptSkills) {
        if (promptSkill.skill.name === skillName) {
          return {
            serverName,
            promptName: promptSkill.promptName,
            skill: promptSkill.skill,
            autoDetected: promptSkill.autoDetected,
          };
        }
      }
    }

    return undefined;
  }

  async getCachedFileSkills(): Promise<CachedFileSkillInfo[]> {
    const definitions = await this.getDefinitions();
    return definitions.skills.map((skill) => ({ ...skill }));
  }

  private async getLiveDefinitions(): Promise<DefinitionsCacheFile> {
    if (!this.liveDefinitionsPromise) {
      this.liveDefinitionsPromise = this.collectLiveDefinitions();
    }
    return this.liveDefinitionsPromise;
  }

  private async collectLiveDefinitions(options?: CollectOptions): Promise<DefinitionsCacheFile> {
    const clients = this.clientManager
      .getAllClients()
      .filter((client) => options?.serverNames === undefined || options.serverNames.includes(client.serverName));
    const failures: DefinitionsCacheFile['failures'] = [];
    const servers: DefinitionsCacheFile['servers'] = {};

    const serverResults = await Promise.all(
      clients.map(async (client): Promise<CachedServerDefinition | null> => {
        try {
          const tools = await client.listTools();
          const advertisedCapabilities = client.getServerCapabilities?.();
          const resources = await this.listResourcesSafe(
            client,
            advertisedCapabilities ? advertisedCapabilities.resources !== undefined : undefined,
          );
          const prompts = await this.listPromptsSafe(
            client,
            advertisedCapabilities ? advertisedCapabilities.prompts !== undefined : undefined,
          );
          const blacklist = new Set(client.toolBlacklist || []);
          const filteredTools = tools.filter((tool) => !blacklist.has(tool.name));
          const promptSkills = await this.collectPromptSkillsForClient(client, prompts.items);

          return {
            serverName: client.serverName,
            serverInstruction: client.serverInstruction,
            omitToolDescription: client.omitToolDescription,
            toolBlacklist: client.toolBlacklist,
            tools: filteredTools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              _meta: tool._meta,
            })),
            resources: resources.items,
            prompts: prompts.items,
            promptSkills,
            capabilityDiscovery: {
              resources: { state: resources.state, error: resources.error },
              prompts: { state: prompts.state, error: prompts.error },
            },
          };
        } catch (error) {
          failures.push({
            serverName: client.serverName,
            error: toErrorMessage(error),
          });
          return null;
        }
      }),
    );

    for (const serverDefinition of serverResults) {
      if (serverDefinition) {
        servers[serverDefinition.serverName] = serverDefinition;
      }
    }

    const cache: DefinitionsCacheFile = {
      version: 2,
      oneMcpVersion: options?.oneMcpVersion,
      generatedAt: new Date().toISOString(),
      configPath: options?.configPath,
      configHash: options?.configHash,
      serverId: options?.serverId,
      servers,
      skills: await this.collectFileSkills(),
      failures,
    };
    this.logCapabilitySummary(cache, 'live');
    return cache;
  }

  private async collectFileSkills(): Promise<CachedFileSkillInfo[]> {
    if (!this.skillService) {
      return [];
    }

    const skills = await this.skillService.getSkills();
    return skills.map((skill) => this.toCachedFileSkill(skill));
  }

  private toCachedFileSkill(skill: Skill): CachedFileSkillInfo {
    return {
      name: skill.name,
      description: skill.description,
      location: skill.location,
      basePath: skill.basePath,
    };
  }

  private async listPromptsSafe(
    client: {
      serverName: string;
      listPrompts(): Promise<McpPromptInfo[]>;
    },
    advertised: boolean | undefined,
  ): Promise<OptionalCapabilityResult<McpPromptInfo>> {
    if (advertised === false) {
      return { items: [], state: 'unsupported' };
    }

    try {
      const prompts = await client.listPrompts();
      return {
        state: 'available',
        items: prompts.map((prompt) => ({
          name: prompt.name,
          description: prompt.description,
          arguments: prompt.arguments?.map((arg) => ({ ...arg })),
        })),
      };
    } catch (error) {
      return isMethodNotFoundError(error)
        ? { items: [], state: 'unsupported' }
        : { items: [], state: 'degraded', error: toErrorMessage(error) };
    }
  }

  private async listResourcesSafe(
    client: {
      serverName: string;
      listResources(): Promise<Array<{ uri: string; name?: string; description?: string; mimeType?: string }>>;
    },
    advertised: boolean | undefined,
  ): Promise<OptionalCapabilityResult<McpResourceInfo>> {
    if (advertised === false) {
      return { items: [], state: 'unsupported' };
    }

    try {
      const resources = await client.listResources();
      return {
        state: 'available',
        items: resources.map((resource) => ({
          uri: resource.uri,
          name: resource.name,
          description: resource.description,
          mimeType: resource.mimeType,
        })),
      };
    } catch (error) {
      return isMethodNotFoundError(error)
        ? { items: [], state: 'unsupported' }
        : { items: [], state: 'degraded', error: toErrorMessage(error) };
    }
  }

  private async collectPromptSkillsForClient(
    client: {
      serverName: string;
      prompts?: Record<string, { skill?: PromptSkillConfig }>;
      getPrompt(name: string): Promise<{ messages?: Array<{ content: unknown }> }>;
    },
    prompts: McpPromptInfo[],
  ): Promise<CachedPromptSkillInfo[]> {
    const configuredPromptNames = new Set(client.prompts ? Object.keys(client.prompts) : []);
    const promptSkills: CachedPromptSkillInfo[] = [];

    if (client.prompts) {
      for (const [promptName, promptConfig] of Object.entries(client.prompts)) {
        if (promptConfig.skill) {
          promptSkills.push({
            promptName,
            skill: { ...promptConfig.skill },
          });
        }
      }
    }

    // Limit auto-detection to avoid excessive requests for servers with many prompts
    const unconfiguredPrompts = prompts
      .filter((prompt) => !configuredPromptNames.has(prompt.name))
      .slice(0, MAX_AUTO_DETECT_PROMPTS);

    const autoDetectedSkills = await Promise.all(
      unconfiguredPrompts.map(async (prompt): Promise<CachedPromptSkillInfo | null> => {
        try {
          const promptResult = await client.getPrompt(prompt.name);
          const textContent =
            promptResult.messages
              ?.map((message) => {
                const content = message.content;
                if (typeof content === 'string') {
                  return content;
                }
                if (content && typeof content === 'object' && 'text' in content) {
                  return String((content as { text: string }).text);
                }
                return '';
              })
              .join('\n') || '';

          const skillExtraction = extractSkillFrontMatter(textContent);
          if (!skillExtraction) {
            return null;
          }

          return {
            promptName: prompt.name,
            skill: skillExtraction.skill,
            autoDetected: true,
          };
        } catch (error) {
          this.logger.warn(
            `${LOG_PREFIX_SKILL_DETECTION} Failed to fetch prompt '${prompt.name}' from ${client.serverName}: ${toErrorMessage(error)}`,
          );
          return null;
        }
      }),
    );

    for (const autoDetectedSkill of autoDetectedSkills) {
      if (autoDetectedSkill) {
        promptSkills.push(autoDetectedSkill);
      }
    }

    return promptSkills;
  }
}
