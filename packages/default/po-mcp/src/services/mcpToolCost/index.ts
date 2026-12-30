import type { CatalogTool } from '../mcpCatalog';

export type CountTokens = (text: string) => number;

/**
 * What one downstream tool would cost if it were added to the model's tool list directly: its
 * name, description and input schema, priced the way the context panel prices every other tool.
 */
export function mcpToolTokens(
  tool: Pick<CatalogTool, 'piName' | 'description' | 'inputSchema'>,
  countTokens: CountTokens,
): number {
  return countTokens(
    JSON.stringify({
      name: tool.piName,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      parameters: tool.inputSchema,
    }),
  );
}

/** Catalog refreshes replace definitions even when the registered name stays the same. */
export function createMcpToolCostCache() {
  let costs = new WeakMap<CatalogTool, number>();
  let counter: CountTokens | undefined;
  return {
    clear() {
      costs = new WeakMap();
      counter = undefined;
    },
    reachable(tools: readonly CatalogTool[], countTokens: CountTokens | undefined): ReadonlyMap<string, number> {
      const result = new Map<string, number>();
      if (!countTokens) return result;
      if (counter !== countTokens) {
        costs = new WeakMap();
        counter = countTokens;
      }
      for (const tool of tools) {
        let cost = costs.get(tool);
        if (cost === undefined) {
          cost = mcpToolTokens(tool, countTokens);
          costs.set(tool, cost);
        }
        result.set(tool.piName, cost);
      }
      return result;
    },
  };
}
