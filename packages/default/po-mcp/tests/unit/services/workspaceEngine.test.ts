import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { McpCatalog } from '../../../src/services/mcpCatalog';
import { makeWorkspaceEngine } from '../../../src/services/workspaceEngine';

it('isolates same-named catalogs, visibility and replacement across sessions and workspaces', () => {
  const engine = Effect.runSync(makeWorkspaceEngine);
  const other = Effect.runSync(makeWorkspaceEngine);
  expect(other).not.toBe(engine);
  function catalog(visibility: string, owner = engine) {
    const catalog = new McpCatalog(undefined, owner);
    catalog.seed({
      servers: [
        { name: 'my.docs', tools: [{ name: 'get', inputSchema: {}, _meta: { ui: { visibility: [visibility] } } }] },
      ],
    });
    return catalog;
  }
  const old = catalog('model');
  const sibling = catalog('app');
  const replacement = catalog('model');
  const expected = [{ name: 'my_docs_get', selector: 'my.docs/get' }];
  expect(old.resolveToolSelectors([' my.docs/get/ ', '*'])).toEqual(expected);
  expect(sibling.resolveToolSelectors(['*'])).toEqual([]);
  old.remove('my.docs');
  expect(old.resolveToolSelectors(['*'])).toEqual([]);
  expect(replacement.resolveToolSelectors(['my.docs'])).toEqual(expected);
  expect(catalog('invalid', other).resolveToolSelectors(['*'])).toEqual([]);
  expect(engine.resolveRemoteSelectors(replacement.allTools(), ['*', 'my.docs/get'])).toEqual([]);
  expect(engine.resolveRemoteSelectors(replacement.allTools(), ['my_docs_get'])).toEqual(['my_docs_get']);
});
it('normalizes nullable and unknown parameter types independently without changing the descriptor', () => {
  const engine = Effect.runSync(makeWorkspaceEngine);
  const inputSchema = {
    required: ['id'],
    properties: { id: { type: ['null', 'integer'] }, other: { type: 'custom' } },
  };
  const tool = engine.toCatalogTool('my.docs', { name: 'get', inputSchema });
  expect(engine.extractMcpParameterSummaries(tool.inputSchema).parameters).toEqual([
    { name: 'id', type: 'integer', required: true },
    { name: 'other', type: 'unknown', required: false },
  ]);
  expect(engine.extractMcpParameterSummaries({ properties: [] }).parameters).toEqual([]);
  expect(inputSchema.properties.id.type).toEqual(['null', 'integer']);
});

it('shares only frozen identifier preparation across warm siblings and retries after failure', () => {
  const engine = Effect.runSync(makeWorkspaceEngine);
  const first = engine.toCatalogTool('my.docs', { name: 'get', inputSchema: { type: 'string' } });
  const prepared = engine.describe('my.docs', 'get');
  const sibling = engine.toCatalogTool('my.docs', { name: 'get', inputSchema: { type: 'number' } });
  expect(engine.describe('my.docs', 'get')).toBe(prepared);
  expect(Object.isFrozen(prepared)).toBe(true);
  expect(Object.isFrozen(prepared.inspector)).toBe(true);
  expect(first.inputSchema.type).toBe('string');
  expect(sibling.inputSchema.type).toBe('number');
  expect(engine.describe('my_docs', 'get').selector).toBe('my_docs/get');
  expect(Effect.runSync(makeWorkspaceEngine).describe('my.docs', 'get')).not.toBe(prepared);
  const malformed = { toJSON: () => 'retry' };
  expect(() => engine.describe(malformed as unknown as string, 'get')).toThrow();
  expect(engine.describe('retry', 'get').piName).toBe('retry_get');
  expect(engine.describe('my.docs', 'get')).toBe(prepared);
});
