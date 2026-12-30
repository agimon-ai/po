import { expect, it, vi } from 'vitest';

import { createMcpToolCostCache } from '../src/services/mcpToolCost';

it('prices each definition once and refreshes same-name replacements and reachable names', () => {
  const cache = createMcpToolCostCache();
  const count = vi.fn((text: string) => text.length);
  const tool = { piName: 'a_echo', serverName: 'a', toolName: 'echo', inputSchema: {} };
  expect(cache.reachable([tool], undefined).size).toBe(0);
  const initial = cache.reachable([tool], count);
  expect(cache.reachable([tool], count)).toEqual(initial);
  expect(count).toHaveBeenCalledTimes(1);
  expect(cache.reachable([{ ...tool, inputSchema: { type: 'object' } }], count)).not.toEqual(initial);
  expect(cache.reachable([], count).size).toBe(0);
  cache.clear();
  cache.reachable([tool], count);
  expect(count).toHaveBeenCalledTimes(3);
  expect(cache.reachable([tool], () => 0).get(tool.piName)).toBe(0);
});
