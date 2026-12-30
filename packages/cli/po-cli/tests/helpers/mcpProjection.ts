import path from 'node:path';

import { createDisabledPoMcpProjection, type PoMcpProjection } from '@agimon-ai/po-core/mcpProjection';

/** Minimal valid projection for persisted-state tests that do not exercise MCP discovery. */
export function testMcpProjection(
  repoRoot: string,
  stagingDirectory = path.join(repoRoot, '.mcp-staging'),
): PoMcpProjection {
  return createDisabledPoMcpProjection({ repoRoot, stagingDirectory });
}
