import {
  extractMcpParameterSummaries,
  sanitizeMcpIdentifier,
  type PoMcpOutboundSnapshot,
} from '@agimon-ai/po-session/mcpOutbound';
import { describe, expect, it } from 'vitest';

import { BrainInputError, BrainNotFoundError, BrainPromptConflict } from '../../src/dataTypes/brainErrors';
import { brainMcpNodeDetail, brainSkillsGraph } from '../../src/services/brain';
import { createBrainApi } from '../../src/services/brainApi';
import { withOutboundMcpGraph, withSessionMcpGraph } from '../../src/types/brainGraph';
import { parseHelpBrainNodeAction } from '../../src/types/brainNodeActions';

describe('Brain MCP visualization and sanitized node-detail contracts', () => {
  it('keeps duplicate tool names across outbound servers distinct and emits re-exports only when producer-attested', () => {
    const outbound: PoMcpOutboundSnapshot = {
      revision: 3,
      ready: true,
      servers: [
        {
          name: 'github',
          source: 'workspace',
          state: 'connected',
          tools: [{ name: 'search', piName: 'github_search', inContext: true }],
        },
        {
          name: 'linear',
          source: 'personal',
          state: 'needs-auth',
          diagnosticCode: 'AUTH_REQUIRED',
          tools: [{ name: 'search', piName: 'linear_search', inContext: false }],
        },
      ],
    };

    const base = withOutboundMcpGraph({ nodes: [], links: [] }, outbound, []);
    const merged = withSessionMcpGraph(
      base,
      {
        revision: 7,
        capabilities: [
          {
            kind: 'tool',
            source: '@agimon-ai/plugin-a',
            name: 'search',
            description: 'Plugin A search',
            active: true,
          },
          {
            kind: 'tool',
            source: '@agimon-ai/plugin-b',
            name: 'search',
            description: 'Plugin B search',
            active: true,
          },
        ],
        reExportLinks: [
          {
            outboundNodeId: 'outbound-mcp-tool:github/search',
            inboundNodeId: 'mcp-tool:@agimon-ai/plugin-a/search',
          },
        ],
      },
      [],
    );

    const nodeIds = new Set(merged.nodes.map((n) => n.id));
    expect(nodeIds.has('mcp-server:github')).toBe(true);
    expect(nodeIds.has('mcp-server:linear')).toBe(true);
    expect(nodeIds.has('outbound-mcp-tool:github/search')).toBe(true);
    expect(nodeIds.has('outbound-mcp-tool:linear/search')).toBe(true);
    expect(nodeIds.has('mcp-tool:@agimon-ai/plugin-a/search')).toBe(true);
    expect(nodeIds.has('mcp-tool:@agimon-ai/plugin-b/search')).toBe(true);

    const reExports = merged.links.filter((l) => l.kinds.includes('re-exports'));
    expect(reExports).toHaveLength(1);
    expect(reExports[0]).toMatchObject({
      source: 'outbound-mcp-tool:github/search',
      target: 'mcp-tool:@agimon-ai/plugin-a/search',
    });
  });

  it('strips untrusted downstream prose, secrets, and invalid parameter keys/types from node-detail', () => {
    const sentinel = 'SECRET_SENTINEL_DO_NOT_LEAK_9911';
    const summary = extractMcpParameterSummaries({
      type: 'object',
      description: sentinel,
      title: sentinel,
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          description: sentinel,
          default: sentinel,
          examples: [sentinel],
          const: sentinel,
          $comment: sentinel,
          enum: [sentinel],
        },
        weird: {
          type: 'custom-untrusted-type',
        },
        'invalid key with spaces!': {
          type: 'string',
        },
      },
    });

    expect(summary.parameters).toEqual([
      { name: 'query', type: 'string', required: true },
      { name: 'weird', type: 'unknown', required: false },
    ]);
    expect(summary.omittedParameterCount).toBe(1);
    expect(summary.parametersTruncated).toBe(false);
    expect(JSON.stringify(summary)).not.toContain(sentinel);
    expect(sanitizeMcpIdentifier('bad\u0000name\u001f\u007fok')).toBe('badnameok');
  });

  it('returns discriminated outbound-tool, inbound-tool, and same-owner inbound-skill details and enforces revision checks', () => {
    const reads = {
      inspectOutboundMcp: (): PoMcpOutboundSnapshot => ({
        revision: 4,
        ready: true,
        servers: [
          {
            name: 'docs',
            source: 'workspace',
            state: 'connected',
            tools: [{ name: 'lookup', piName: 'docs_lookup', inContext: true }],
          },
        ],
      }),
      readOutboundMcpToolDetail: (serverName: string, toolName: string, revision: number) => {
        if (revision !== 4) return { status: 'stale' as const, currentRevision: 4 };
        if (serverName !== 'docs' || toolName !== 'lookup') return { status: 'not_found' as const, currentRevision: 4 };
        return {
          status: 'ok' as const,
          detail: {
            kind: 'outbound-mcp-tool' as const,
            nodeId: 'outbound-mcp-tool:docs/lookup',
            revision: 4,
            serverName: 'docs',
            toolName: 'lookup',
            piName: 'docs_lookup',
            source: 'workspace' as const,
            serverState: 'connected' as const,
            inContext: true,
            parameters: [{ name: 'topic', type: 'string' as const, required: true }],
            omittedParameterCount: 0,
            parametersTruncated: false,
          },
        };
      },
      inspectSessionMcp: () => ({
        revision: 9,
        capabilities: [
          { kind: 'tool' as const, source: '@agimon-ai/plugin-a', name: 'run', description: 'A run', active: true },
          { kind: 'tool' as const, source: '@agimon-ai/plugin-b', name: 'run', description: 'B run', active: true },
          {
            kind: 'skill' as const,
            source: '@agimon-ai/plugin-a',
            name: 'guide',
            description: 'Guide A',
            active: true,
            guides: ['run'],
          },
          {
            kind: 'skill' as const,
            source: '@agimon-ai/plugin-b',
            name: 'guide',
            description: 'Guide B',
            active: true,
            guides: ['run'],
          },
        ],
      }),
      readToolSurface: () => ({
        revision: 9,
        tools: [
          {
            name: 'run',
            label: 'Run',
            description: 'SECRET_TOOL_PROSE',
            parameters: {
              type: 'object',
              properties: { cmd: { type: 'string', description: 'SECRET_PARAM_PROSE' } },
              required: ['cmd'],
            } as never,
          },
        ],
        skills: [{ name: 'guide', description: 'SECRET_SKILL_PROSE', uri: 'skill://guide' }],
      }),
    };

    const graph = brainSkillsGraph([], [], [], reads);
    expect(graph.nodes.some((n) => n.id === 'outbound-mcp-tool:docs/lookup')).toBe(true);
    expect(graph.nodes.some((n) => n.id === 'mcp-skill:@agimon-ai/plugin-a/guide')).toBe(true);
    expect(graph.nodes.some((n) => n.id === 'mcp-skill:@agimon-ai/plugin-b/guide')).toBe(true);

    const outDetail = brainMcpNodeDetail(reads, { nodeId: 'outbound-mcp-tool:docs/lookup', revision: 4 });
    expect(outDetail.kind).toBe('outbound-mcp-tool');
    expect(() => brainMcpNodeDetail(reads, { nodeId: 'outbound-mcp-tool:docs/lookup', revision: 3 })).toThrow(
      BrainPromptConflict,
    );
    expect(() => brainMcpNodeDetail(reads, { nodeId: 'outbound-mcp-tool:docs/missing', revision: 4 })).toThrow(
      BrainNotFoundError,
    );
    expect(() => brainMcpNodeDetail(reads, { nodeId: 'bad-id', revision: 4 })).toThrow(BrainInputError);

    const inTool = brainMcpNodeDetail(reads, { nodeId: 'mcp-tool:@agimon-ai/plugin-a/run', revision: 9 });
    expect(inTool).toMatchObject({
      kind: 'inbound-mcp-tool',
      source: '@agimon-ai/plugin-a',
      grantScopeNote: 'connection-dependent',
      parameters: [{ name: 'cmd', type: 'string', required: true }],
    });
    expect(JSON.stringify(inTool)).not.toContain('SECRET_');

    const skillA = brainMcpNodeDetail(reads, { nodeId: 'mcp-skill:@agimon-ai/plugin-a/guide', revision: 9 });
    const skillB = brainMcpNodeDetail(reads, { nodeId: 'mcp-skill:@agimon-ai/plugin-b/guide', revision: 9 });
    expect(skillA).toMatchObject({
      kind: 'inbound-mcp-skill',
      source: '@agimon-ai/plugin-a',
      guidedToolIds: ['mcp-tool:@agimon-ai/plugin-a/run'],
      hasBody: true,
    });
    expect(skillB).toMatchObject({
      kind: 'inbound-mcp-skill',
      source: '@agimon-ai/plugin-b',
      guidedToolIds: ['mcp-tool:@agimon-ai/plugin-b/run'],
      hasBody: true,
    });
    expect(() => brainMcpNodeDetail(reads, { nodeId: 'mcp-skill:@agimon-ai/plugin-a/guide', revision: 8 })).toThrow(
      BrainPromptConflict,
    );
  });

  it('serves /session/node-detail over HTTP with Cache-Control: no-store and proper status codes', async () => {
    const api = createBrainApi(
      { services: () => ({}) as never, slots: () => ({}) as never },
      undefined,
      undefined,
      () => ({
        inspectSessionMcp: () => ({
          revision: 2,
          capabilities: [
            { kind: 'tool', source: '@agimon-ai/po-plan', name: 'write_plan', description: 'Plan', active: true },
          ],
        }),
      }),
    );
    const handler = api.start({ scope: 'session', onNotice: () => undefined });
    const ok = await handler.fetch(
      new Request('http://local/session/node-detail?nodeId=mcp-tool:@agimon-ai/po-plan/write_plan&revision=2'),
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await ok.json()).toMatchObject({ kind: 'inbound-mcp-tool', toolName: 'write_plan' });

    const stale = await handler.fetch(
      new Request('http://local/session/node-detail?nodeId=mcp-tool:@agimon-ai/po-plan/write_plan&revision=1'),
    );
    expect(stale.status).toBe(409);

    const missing = await handler.fetch(
      new Request('http://local/session/node-detail?nodeId=mcp-tool:@agimon-ai/po-plan/nope&revision=2'),
    );
    expect(missing.status).toBe(404);

    const bad = await handler.fetch(new Request('http://local/session/node-detail?nodeId=bad&revision=abc'));
    expect(bad.status).toBe(400);
    handler.close?.();
  });

  it('validates help.brain.node-actions slot fills at install time via parseHelpBrainNodeAction', () => {
    expect(
      parseHelpBrainNodeAction({
        id: 'open-connect',
        label: 'Open Connect MCP',
        matches: () => true,
        run: () => undefined,
      }),
    ).not.toBeNull();
    expect(parseHelpBrainNodeAction(null)).toBeNull();
    expect(parseHelpBrainNodeAction({ id: '', label: 'Bad', matches: () => true, run: () => undefined })).toBeNull();
    expect(
      parseHelpBrainNodeAction({ id: 'ok', label: 'Bad\nControl', matches: () => true, run: () => undefined }),
    ).toBeNull();
    expect(parseHelpBrainNodeAction({ id: 'ok', label: 'Missing fn', matches: true, run: () => undefined })).toBeNull();
  });
});
