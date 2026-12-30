import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import type { StyleSystemCatalogComponent } from '../../types/styleSystemCatalog';
import { extractStoryExports } from '../storyPreview/exports';
import { stripComments } from './comments';

// Each parser depends only on admitted content, never a path or the reader's authority.
function memoize<T>(parse: (source: string) => T) {
  const entries = new Map<string, T>();
  return (source: string) => {
    const key = sha256(JSON.stringify(source));
    const hit = entries.get(key);
    if (hit !== undefined) return hit;
    const result = parse(source);
    if (entries.size >= 128) entries.delete(entries.keys().next().value!);
    entries.set(key, result);
    return result;
  };
}

export function tokenDeclarations(source: string) {
  return Object.freeze([...stripComments(source).matchAll(/(--[A-Za-z0-9_-]+)\s*:/gu)].map((match) => match[1]!));
}

export function createStyleIndexes() {
  const orders = new Map<string, readonly number[]>();
  return {
    tokens: memoize(tokenDeclarations),
    storyExports: memoize((source) => Object.freeze(extractStoryExports(source).map((entry) => Object.freeze(entry)))),
    // Keep only the ordering index, never project settings, diagnostics or session objects.
    components(rows: readonly StyleSystemCatalogComponent[]) {
      const key = sha256(JSON.stringify(rows.map((row) => [row.title, row.storyPath])));
      let order = orders.get(key);
      if (!order) {
        order = Object.freeze(
          rows
            .map((_, i) => i)
            .sort(
              (a, b) =>
                rows[a]!.title.localeCompare(rows[b]!.title) || rows[a]!.storyPath.localeCompare(rows[b]!.storyPath),
            ),
        );
        if (orders.size >= 8) orders.delete(orders.keys().next().value!);
        orders.set(key, order);
      }
      return order.map((i) => rows[i]!);
    },
  };
}
export type StyleIndexes = ReturnType<typeof createStyleIndexes>;
export const WorkspaceEngine = defineServiceContract<StyleIndexes>()('po/style-system/indexes', {
  scope: 'workspace',
  description: 'Content-derived component, story export and token indexes.',
});
export const makeWorkspaceEngine = Effect.sync(createStyleIndexes);
