import { it, vi, expect } from 'vitest';
const loads = vi.hoisted(() => [] as string[]);
vi.mock('@modelcontextprotocol/client', () => {
  loads.push('sdk');
  return {};
});
vi.mock('@agimon-ai/po-mcp-proxy', () => {
  loads.push('proxy');
  return {};
});
vi.mock('gpt-tokenizer', () => {
  loads.push('tokenizer');
  return {};
});
it('loads Node orchestration without evaluating SDK, proxy or tokenizer', async () => {
  await import('../src/services/serverRuntime');
  await import('../src/services/mcpSettingsManager');
  await import('../src/services/mcpRuntime');
  await import('../src/services/remoteMcp');
  await import('../src/services/mcpConnections');
  expect(loads).toEqual([]);
  await Promise.all([
    import('@modelcontextprotocol/client'),
    import('@agimon-ai/po-mcp-proxy'),
    import('gpt-tokenizer'),
  ]);
  expect(loads.sort()).toEqual(['proxy', 'sdk', 'tokenizer']);
});
