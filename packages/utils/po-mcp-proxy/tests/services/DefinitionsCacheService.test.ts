import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk-v1/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { DefinitionsCacheService } from '../../src/services/DefinitionsCacheService';
import type { McpClientManagerService } from '../../src/services/McpClientManagerService';
import type { SkillService } from '../../src/services/SkillService';
import type { DefinitionsCacheFile, McpClientConnection, Skill } from '../../src/types';

function createMockClient(serverName: string): McpClientConnection {
  return {
    serverName,
    serverInstruction: `${serverName} instruction`,
    prompts: {
      configured_prompt: {
        skill: {
          name: 'configured-skill',
          description: 'Configured skill description',
        },
      },
    },
    transport: 'stdio',
    getServerCapabilities: vi.fn().mockReturnValue({
      tools: {},
      resources: {},
      prompts: {},
    }),
    listTools: vi.fn().mockResolvedValue([
      {
        name: 'tool_one',
        description: 'Tool one description',
        inputSchema: { type: 'object', properties: {} },
        _meta: {
          'agiflowai/capabilities': ['search', 'documentation'],
        },
      },
    ]),
    listResources: vi.fn().mockResolvedValue([]),
    listPrompts: vi.fn().mockResolvedValue([
      {
        name: 'configured_prompt',
        description: 'Configured prompt',
      },
      {
        name: 'auto_prompt',
        description: 'Auto prompt',
      },
    ]),
    callTool: vi.fn(),
    readResource: vi.fn(),
    getPrompt: vi.fn().mockImplementation(async (promptName: string) => ({
      messages: [
        {
          content:
            promptName === 'auto_prompt'
              ? '---\nname: auto-skill\ndescription: Auto detected skill\n---\nUse this skill'
              : 'Configured prompt body',
        },
      ],
    })),
    close: vi.fn(),
  };
}

function createMockSkill(name: string, description: string): Skill {
  return {
    name,
    description,
    content: `# ${name}`,
    location: 'project',
    basePath: `/skills/${name}`,
  };
}

describe('DefinitionsCacheService', () => {
  it('never collects dynamically added servers into a config-source cache', async () => {
    const configured = createMockClient('configured');
    const ephemeral = createMockClient('session-only');
    const manager = { getAllClients: () => [configured, ephemeral] } as unknown as McpClientManagerService;
    const service = new DefinitionsCacheService(manager);
    const cache = await service.collectForCache({ serverNames: ['configured'] });
    expect(Object.keys(cache.servers)).toEqual(['configured']);
    expect(ephemeral.listTools).not.toHaveBeenCalled();
  });
  let tempDir: string;
  let mockClientManager: McpClientManagerService;
  let mockSkillService: SkillService;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'mcp-proxy-definitions-'));
    mockClientManager = {
      getAllClients: vi.fn().mockReturnValue([createMockClient('server-a')]),
      getKnownServerNames: vi.fn().mockReturnValue(['server-a']),
    } as unknown as McpClientManagerService;
    mockSkillService = {
      getSkills: vi.fn().mockResolvedValue([createMockSkill('local-skill', 'Local skill')]),
    } as unknown as SkillService;
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('collects tools, prompts, and prompt skills for cache generation', async () => {
    const service = new DefinitionsCacheService(mockClientManager, mockSkillService);
    const cache = await service.collectForCache({
      configPath: '/tmp/mcp-config.yaml',
      serverId: 'server-id',
    });

    expect(cache.serverId).toBe('server-id');
    expect(cache.configPath).toBe('/tmp/mcp-config.yaml');
    expect(cache.skills).toEqual([
      {
        name: 'local-skill',
        description: 'Local skill',
        location: 'project',
        basePath: '/skills/local-skill',
      },
    ]);
    expect(cache.servers['server-a'].tools).toHaveLength(1);
    expect(cache.servers['server-a'].tools[0]._meta).toEqual({
      'agiflowai/capabilities': ['search', 'documentation'],
    });
    expect(cache.servers['server-a'].resources).toEqual([]);
    expect(cache.servers['server-a'].prompts).toHaveLength(2);
    expect(cache.servers['server-a'].promptSkills).toEqual([
      {
        promptName: 'configured_prompt',
        skill: {
          name: 'configured-skill',
          description: 'Configured skill description',
        },
      },
      {
        promptName: 'auto_prompt',
        skill: {
          name: 'auto-skill',
          description: 'Auto detected skill',
        },
        autoDetected: true,
      },
    ]);
  });

  it('writes and reads JSON cache files', async () => {
    const cachePath = join(tempDir, 'definitions.json');
    const cache: DefinitionsCacheFile = {
      version: 2,
      generatedAt: new Date().toISOString(),
      configPath: '/tmp/mcp-config.yaml',
      serverId: 'server-id',
      servers: {
        'server-a': {
          serverName: 'server-a',
          tools: [],
          resources: [],
          prompts: [],
          promptSkills: [],
        },
      },
      skills: [],
      failures: [],
    };

    await DefinitionsCacheService.writeToFile(cachePath, cache, createNodeProxyHost());
    const loaded = await DefinitionsCacheService.readFromFile(cachePath, createNodeProxyHost());

    expect(loaded).toEqual(cache);
  });

  it('classifies absent, invalid, stale, and usable cache files', async () => {
    const absentPath = join(tempDir, 'absent.json');
    await expect(DefinitionsCacheService.inspectFile(absentPath, {}, createNodeProxyHost())).resolves.toEqual({
      state: 'absent',
      cachePath: absentPath,
    });

    const invalidPath = join(tempDir, 'invalid.json');
    await writeFile(invalidPath, '{not-json', 'utf-8');
    await expect(DefinitionsCacheService.inspectFile(invalidPath, {}, createNodeProxyHost())).resolves.toMatchObject({
      state: 'invalid',
      cachePath: invalidPath,
      reason: 'unreadable',
    });

    const cachePath = join(tempDir, 'usable.json');
    const cache: DefinitionsCacheFile = {
      version: 2,
      generatedAt: new Date().toISOString(),
      configHash: 'expected',
      oneMcpVersion: '1.0.0',
      servers: {},
      skills: [],
      failures: [],
    };
    await DefinitionsCacheService.writeToFile(cachePath, cache, createNodeProxyHost());

    await expect(
      DefinitionsCacheService.inspectFile(
        cachePath,
        { configHash: 'expected', oneMcpVersion: '1.0.0' },
        createNodeProxyHost(),
      ),
    ).resolves.toEqual({ state: 'usable', cachePath, cache });
    await expect(
      DefinitionsCacheService.inspectFile(
        cachePath,
        { configHash: 'changed', oneMcpVersion: '1.0.0' },
        createNodeProxyHost(),
      ),
    ).resolves.toEqual({ state: 'invalid', cachePath, reason: 'metadata_mismatch' });
  });

  it('rejects a pre-upgrade cache rather than serving stale protocol-era definitions', async () => {
    const cachePath = join(tempDir, 'pre-upgrade.json');
    await writeFile(cachePath, JSON.stringify({ version: 1, servers: {}, skills: [], failures: [] }), 'utf-8');

    await expect(DefinitionsCacheService.readFromFile(cachePath, createNodeProxyHost())).rejects.toThrow(
      'incompatible format',
    );
    await expect(DefinitionsCacheService.inspectFile(cachePath, {}, createNodeProxyHost())).resolves.toEqual({
      state: 'invalid',
      cachePath,
      reason: 'incompatible_schema',
    });
  });

  it('requires complete metadata when validating against a requested configuration', () => {
    const incomplete: DefinitionsCacheFile = {
      version: 2,
      generatedAt: new Date().toISOString(),
      servers: {},
      skills: [],
      failures: [],
    };

    expect(DefinitionsCacheService.isCacheValid(incomplete, { configHash: 'expected' })).toBe(false);
    expect(DefinitionsCacheService.isCacheValid(incomplete, { oneMcpVersion: '1.0.0' })).toBe(false);
    expect(DefinitionsCacheService.isCacheValid({ ...incomplete, version: 1 }, {})).toBe(false);
  });

  it('defaults missing optional cache skill fields to empty arrays', async () => {
    const cachePath = join(tempDir, 'legacy-definitions.json');
    await DefinitionsCacheService.writeToFile(
      cachePath,
      {
        version: 2,
        generatedAt: new Date().toISOString(),
        servers: {
          'server-a': {
            serverName: 'server-a',
            tools: [],
            resources: [],
            prompts: [],
            promptSkills: [],
          },
        },
        skills: [],
        failures: [],
      },
      createNodeProxyHost(),
    );

    const rawContent = JSON.stringify({
      version: 2,
      generatedAt: new Date().toISOString(),
      servers: {
        'server-a': {
          serverName: 'server-a',
        },
      },
    });

    await rm(cachePath, { force: true });
    await writeFile(cachePath, rawContent, 'utf-8');

    const loaded = await DefinitionsCacheService.readFromFile(cachePath, createNodeProxyHost());

    expect(loaded.skills).toEqual([]);
    expect(loaded.failures).toEqual([]);
    expect(loaded.servers['server-a'].tools).toEqual([]);
    expect(loaded.servers['server-a'].resources).toEqual([]);
    expect(loaded.servers['server-a'].prompts).toEqual([]);
    expect(loaded.servers['server-a'].promptSkills).toEqual([]);
  });

  it('uses cached definitions without re-listing live tools', async () => {
    const client = createMockClient('server-a');
    const cache: DefinitionsCacheFile = {
      version: 2,
      generatedAt: new Date().toISOString(),
      servers: {
        'server-a': {
          serverName: 'server-a',
          serverInstruction: 'cached instruction',
          tools: [
            {
              name: 'cached_tool',
              description: 'Cached tool description',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
          resources: [],
          prompts: [],
          promptSkills: [],
        },
      },
      skills: [],
      failures: [],
    };

    const clientManager = {
      getAllClients: vi.fn().mockReturnValue([client]),
      getKnownServerNames: vi.fn().mockReturnValue(['server-a']),
    } as unknown as McpClientManagerService;

    const service = new DefinitionsCacheService(clientManager, undefined, { cacheData: cache });
    const serverDefinitions = await service.getServerDefinitions();

    expect(serverDefinitions[0].tools[0].name).toBe('cached_tool');
    expect(client.listTools).not.toHaveBeenCalled();
    expect(client.listPrompts).not.toHaveBeenCalled();
  });

  it('rediscovers live definitions when an embedded caller supplies an old cache', async () => {
    const client = createMockClient('server-a');
    const oldCache: DefinitionsCacheFile = {
      version: 1,
      generatedAt: new Date().toISOString(),
      servers: {
        'server-a': {
          serverName: 'server-a',
          tools: [{ name: 'stale_tool', description: 'Old catalog', inputSchema: { type: 'object' } }],
          resources: [],
          prompts: [],
          promptSkills: [],
        },
      },
      skills: [],
      failures: [],
    };
    const manager = {
      getAllClients: vi.fn().mockReturnValue([client]),
      getKnownServerNames: vi.fn().mockReturnValue(['server-a']),
    } as unknown as McpClientManagerService;

    const service = new DefinitionsCacheService(manager, undefined, { cacheData: oldCache });
    const definitions = await service.getServerDefinitions();

    expect(client.listTools).toHaveBeenCalledOnce();
    expect(definitions[0].tools[0].name).toBe('tool_one');
  });

  it('finds matching servers for cached resources', async () => {
    const cache: DefinitionsCacheFile = {
      version: 2,
      generatedAt: new Date().toISOString(),
      servers: {
        'server-a': {
          serverName: 'server-a',
          tools: [],
          resources: [
            {
              uri: 'file:///tmp/example.txt',
              name: 'example.txt',
            },
          ],
          prompts: [],
          promptSkills: [],
        },
      },
      skills: [],
      failures: [],
    };

    const service = new DefinitionsCacheService(mockClientManager, undefined, { cacheData: cache });

    await expect(service.getServersForResource('file:///tmp/example.txt')).resolves.toEqual(['server-a']);
  });

  it('derives a home-directory cache path from the sanitized absolute config path', () => {
    expect(DefinitionsCacheService.getDefaultCachePath('/tmp/project/mcp-config.yaml', createNodeProxyHost())).toBe(
      join(homedir(), '.mcp-proxy', 'tmp_project_mcp-config.yaml.definitions-cache.json'),
    );
  });

  it('collapses repeated unsafe characters when sanitizing the config path', () => {
    expect(
      DefinitionsCacheService.getDefaultCachePath(
        '/tmp///project///nested config///mcp config.yaml',
        createNodeProxyHost(),
      ),
    ).toBe(join(homedir(), '.mcp-proxy', 'tmp_project_nested_config_mcp_config.yaml.definitions-cache.json'));
  });

  it('validates cache metadata', () => {
    expect(
      DefinitionsCacheService.isCacheValid(
        {
          version: 2,
          generatedAt: new Date().toISOString(),
          configHash: 'abc',
          oneMcpVersion: '1.0.0',
          servers: {},
          skills: [],
          failures: [],
        },
        { configHash: 'abc', oneMcpVersion: '1.0.0' },
      ),
    ).toBe(true);

    expect(
      DefinitionsCacheService.isCacheValid(
        {
          version: 2,
          generatedAt: new Date().toISOString(),
          configHash: 'abc',
          oneMcpVersion: '1.0.0',
          servers: {},
          skills: [],
          failures: [],
        },
        { configHash: 'xyz', oneMcpVersion: '1.0.0' },
      ),
    ).toBe(false);
  });

  it('skips optional discovery methods that the server does not advertise', async () => {
    const client = createMockClient('server-a');
    vi.mocked(client.getServerCapabilities!).mockReturnValue({ tools: {} });
    const logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const clientManager = {
      getAllClients: vi.fn().mockReturnValue([client]),
      getKnownServerNames: vi.fn().mockReturnValue(['server-a']),
    } as unknown as McpClientManagerService;
    const service = new DefinitionsCacheService(clientManager, undefined, undefined, logger);

    const cache = await service.collectForCache();

    expect(client.listResources).not.toHaveBeenCalled();
    expect(client.listPrompts).not.toHaveBeenCalled();
    expect(cache.servers['server-a'].capabilityDiscovery).toEqual({
      resources: { state: 'unsupported' },
      prompts: { state: 'unsupported' },
    });
    expect(logger.debug).toHaveBeenCalledTimes(1);
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('MCP server capability summary'),
      expect.objectContaining({ source: 'live', degraded: false }),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('treats method-not-found responses as unsupported optional capabilities', async () => {
    const client = createMockClient('server-a');
    vi.mocked(client.getServerCapabilities!).mockReturnValue(undefined);
    vi.mocked(client.listResources).mockRejectedValue(new McpError(ErrorCode.MethodNotFound, 'Method not found'));
    vi.mocked(client.listPrompts).mockRejectedValue(new McpError(ErrorCode.MethodNotFound, 'Method not found'));
    const clientManager = {
      getAllClients: vi.fn().mockReturnValue([client]),
      getKnownServerNames: vi.fn().mockReturnValue(['server-a']),
    } as unknown as McpClientManagerService;
    const logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const service = new DefinitionsCacheService(clientManager, undefined, undefined, logger);

    const cache = await service.collectForCache();

    expect(cache.servers['server-a'].capabilityDiscovery).toEqual({
      resources: { state: 'unsupported' },
      prompts: { state: 'unsupported' },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('reports genuine optional capability failures in one degraded summary', async () => {
    const client = createMockClient('server-a');
    vi.mocked(client.getServerCapabilities!).mockReturnValue(undefined);
    vi.mocked(client.listResources).mockRejectedValue(new Error('Resource transport failed'));
    const clientManager = {
      getAllClients: vi.fn().mockReturnValue([client]),
      getKnownServerNames: vi.fn().mockReturnValue(['server-a']),
    } as unknown as McpClientManagerService;
    const logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const service = new DefinitionsCacheService(clientManager, undefined, undefined, logger);

    const cache = await service.collectForCache();

    expect(cache.servers['server-a'].capabilityDiscovery?.resources).toEqual({
      state: 'degraded',
      error: 'Resource transport failed',
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('MCP server capability summary'),
      expect.objectContaining({ source: 'live', degraded: true }),
    );
  });
});
