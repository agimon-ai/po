import { Check } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import {
  PO_MCP_SESSION_ENV_VAR,
  PoMcpSessionConfigSchema,
  poMcpSessionEnvironment,
  parsePoMcpSessionConfig,
  readPoMcpSessionConfig,
  serializePoMcpSessionConfig,
  type PoMcpSessionConfig,
} from '../../src/exports/mcpSession';

const config: PoMcpSessionConfig = {
  enabled: true,
  repoRoot: '/workspace',
  stagingDirectory: '/tmp/po-mcp',
  pluginConfigPaths: ['/plugins/example/.mcp.json'],
  allowlist: { servers: ['pencil'], proxy: ['log-sink'] },
};

describe('Po MCP session wire', () => {
  it('round-trips a validated neutral session document', () => {
    const serialized = serializePoMcpSessionConfig(config);
    expect(parsePoMcpSessionConfig(serialized)).toEqual(config);
    expect(poMcpSessionEnvironment(config)).toEqual({ [PO_MCP_SESSION_ENV_VAR]: serialized });
    expect(readPoMcpSessionConfig({ [PO_MCP_SESSION_ENV_VAR]: serialized })).toEqual(config);
    expect(Check(PoMcpSessionConfigSchema, config)).toBe(true);
  });

  it('returns absence for missing or malformed wire input', () => {
    expect(readPoMcpSessionConfig({})).toBeUndefined();
    expect(parsePoMcpSessionConfig('{')).toBeUndefined();
    expect(parsePoMcpSessionConfig(JSON.stringify({ repoRoot: '/workspace' }))).toBeUndefined();
  });

  it('rejects invalid configuration at serialization', () => {
    const invalid = { ...config, stagingDirectory: '' } as PoMcpSessionConfig;
    expect(() => serializePoMcpSessionConfig(invalid)).toThrow('Invalid Po MCP session config');
  });
});
