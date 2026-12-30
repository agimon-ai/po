import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import { PO_MCP_TOOL_RESOLVER_CONTRACT, type PoMcpToolResolverService } from '../../src/exports/mcpToolResolver';

async function sessionScope() {
  const host = await PoServerScope.open('host');
  const workspace = await PoServerScope.open('workspace', host);
  return { scope: await PoServerScope.open('session', workspace), host };
}

describe('PO_MCP_TOOL_RESOLVER_CONTRACT', () => {
  it('discovers an MCP tool resolver only while its binding is live', async () => {
    const { scope, host } = await sessionScope();
    const resolver: PoMcpToolResolverService = {
      generation: 'mcp-1',
      resolve: (selectors) => selectors.map((selector) => ({ selector, name: `resolved_${selector}` })),
    };
    const release = await scope.bind(PO_MCP_TOOL_RESOLVER_CONTRACT, resolver);
    expect(scope.resolve(PO_MCP_TOOL_RESOLVER_CONTRACT)).toBe(resolver);
    expect(scope.resolve(PO_MCP_TOOL_RESOLVER_CONTRACT)?.resolve(['pencil/screenshot'])).toEqual([
      { selector: 'pencil/screenshot', name: 'resolved_pencil/screenshot' },
    ]);
    await release();
    expect(scope.resolve(PO_MCP_TOOL_RESOLVER_CONTRACT)).toBeUndefined();
    await host.dispose();
  });

  it('rejects a second MCP tool resolver provider on the same host', async () => {
    const { scope, host } = await sessionScope();
    const resolver: PoMcpToolResolverService = { generation: 'mcp-1', resolve: () => [] };
    await scope.bind(PO_MCP_TOOL_RESOLVER_CONTRACT, resolver);

    await expect(scope.bind(PO_MCP_TOOL_RESOLVER_CONTRACT, { generation: 'mcp-2', resolve: () => [] })).rejects.toThrow(
      'is already provided',
    );
    expect(scope.resolve(PO_MCP_TOOL_RESOLVER_CONTRACT)).toBe(resolver);
    await host.dispose();
  });
});
