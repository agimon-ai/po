import { Check } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import {
  createDisabledPoMcpProjection,
  createPoMcpProjectionService,
  PO_MCP_PROJECTION_CONTRACT,
  PoMcpProjectionSchema,
} from '../../src/schemas/mcpProjection';
import { PoServerScope } from '../../src/server/serverScope';

const enabledProjection = {
  version: 1 as const,
  enabled: true,
  fingerprint: 'sha256:projection',
  repoRoot: '/repo',
  stagingDirectory: '/run/session',
  generatedConfigPath: '/run/session/mcp.json',
  sources: [
    {
      sourceId: 'plugin:weather',
      owner: 'plugin' as const,
      format: 'agent-plugin-v1' as const,
      configPath: '/plugins/weather/mcp.json',
      contentDigest: 'sha256:source',
      pluginId: 'weather',
      pluginRoot: '/plugins/weather',
      pluginDataDirectory: '/data/weather',
      mcpSchemaUrl: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json' as const,
    },
  ],
  allowlist: { servers: ['weather'] },
};

describe('Po MCP projection contract', () => {
  it('validates native and Agent Plugin sources as a closed versioned document', () => {
    expect(Check(PoMcpProjectionSchema, enabledProjection)).toBe(true);
    expect(Check(PoMcpProjectionSchema, { ...enabledProjection, unknown: true })).toBe(false);
    expect(
      Check(PoMcpProjectionSchema, {
        ...enabledProjection,
        sources: [{ ...enabledProjection.sources[0], mcpSchemaUrl: undefined }],
      }),
    ).toBe(false);
  });

  it('creates an explicit disabled projection without a cwd fallback source', () => {
    const projection = createDisabledPoMcpProjection({ repoRoot: '/repo', stagingDirectory: '/run/session' });
    const rebased = createDisabledPoMcpProjection({ repoRoot: '/repo', stagingDirectory: '/run/next-session' });

    expect(projection).toMatchObject({ version: 1, enabled: false, repoRoot: '/repo', sources: [] });
    expect(projection.fingerprint).toContain('"enabled":false');
    expect(rebased.fingerprint).toBe(projection.fingerprint);
    expect(Object.isFrozen(projection)).toBe(true);
    expect(Object.isFrozen(projection.sources)).toBe(true);
  });

  it('publishes a generation-bound immutable snapshot through the session scope', async () => {
    const root = await PoServerScope.open('session');
    const source = structuredClone(enabledProjection);
    const service = createPoMcpProjectionService({
      sessionId: 'session-1',
      generation: 'generation-1',
      projection: source,
    });
    const unpublish = await root.bind(PO_MCP_PROJECTION_CONTRACT, service);

    source.sources[0].pluginRoot = '/mutated';
    const published = root.resolve(PO_MCP_PROJECTION_CONTRACT)!;
    expect(published.sessionId).toBe('session-1');
    expect(published.generation).toBe('generation-1');
    const publishedSource = published.getSnapshot().sources[0];
    expect(publishedSource?.format === 'agent-plugin-v1' ? publishedSource.pluginRoot : undefined).toBe(
      '/plugins/weather',
    );
    expect(Object.isFrozen(published.getSnapshot().sources[0])).toBe(true);

    await unpublish();
    expect(root.resolve(PO_MCP_PROJECTION_CONTRACT)).toBeUndefined();
    await root.dispose();
  });

  it('rejects incomplete service identities and invalid projection values', () => {
    expect(() =>
      createPoMcpProjectionService({ sessionId: '', generation: 'generation-1', projection: enabledProjection }),
    ).toThrow('session id');
    expect(() =>
      createPoMcpProjectionService({ sessionId: 'session-1', generation: '', projection: enabledProjection }),
    ).toThrow('generation');
    expect(() =>
      createPoMcpProjectionService({
        sessionId: 'session-1',
        generation: 'generation-1',
        projection: null as never,
      }),
    ).toThrow('Invalid Po MCP projection at /');
  });
});
