import { createPoMcpProjectionService, type PoMcpProjection } from '@agimon-ai/po-core/mcpProjection';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { ContextualCache, defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import type { PoConfig } from '../../types/config';
import { configFromText, discoverConfig } from '../config/core';
import { createPromptTemplates } from '../inputTemplate';
import { parseReviewPolicy } from '../reviewConfig';
import type { ReviewModelCandidate } from '../reviewConfig/type';

type Locations = ReturnType<typeof discoverConfig>;
export interface ConfigEngine {
  readonly templates: ReturnType<typeof createPromptTemplates>;
  parseReview: (file: string, text: string) => Promise<ReviewModelCandidate[] | undefined>;
  projection: typeof createPoMcpProjectionService;
  discover(root: string, home: string, poHome?: string, name?: string): Promise<Locations>;
  parse(file: string, text: string): Promise<PoConfig>;
}
export const ConfigWorkspaceEngine = defineServiceContract<ConfigEngine>()('po/config-engine', {
  scope: 'workspace',
  description: 'Discover config layers and parse non-sensitive file metadata.',
});
export const makeConfigEngine = Effect.gen(function* () {
  const path = yield* Path.Path;
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const locations = yield* ContextualCache.make<string, Locations>(32);
  const documents = yield* ContextualCache.make<string, PoConfig | undefined>(64);
  const reviews = yield* ContextualCache.make<string, ReviewModelCandidate[] | undefined>(64);
  // ContextualCache clones on read. Intern only the validated, deeply frozen snapshot instead.
  const projections = new Map<string, PoMcpProjection>();
  return {
    templates: createPromptTemplates(),
    parseReview(file, text) {
      const key = sha256(JSON.stringify([file, text]));
      return run(reviews.read(key, () => Effect.sync(() => parseReviewPolicy(text, file))));
    },
    projection(input) {
      const { sessionId, generation, projection } = input;
      const key = sha256(JSON.stringify(projection));
      const snapshot = projections.get(key);
      if (snapshot && sessionId && generation)
        return Object.freeze({ sessionId, generation, getSnapshot: () => snapshot });
      const service = createPoMcpProjectionService(input);
      if (projections.size >= 32) projections.delete(projections.keys().next().value!);
      projections.set(key, service.getSnapshot());
      return service;
    },
    async discover(root, home, PO_HOME, PO_ENVIRONMENT) {
      const env = { PO_HOME, PO_ENVIRONMENT };
      const key = sha256(
        JSON.stringify([
          root,
          home,
          PO_HOME,
          PO_ENVIRONMENT,
          path.resolve(root),
          path.resolve(home),
          PO_HOME && path.resolve(PO_HOME.trim()),
        ]),
      );
      return run(locations.read(key, () => Effect.sync(() => discoverConfig(path, root, home, env))));
    },
    async parse(file, text) {
      // The caller re-reads authorized bytes on every lookup, before policy and overrides.
      const key = sha256(JSON.stringify([file, text]));
      let local: PoConfig | undefined;
      const parsed = await run(
        documents.read(key, () =>
          Effect.sync(() => {
            local = configFromText(text, file);
            // Only parsed policy sections. Never retain provider settings, credentials or raw documents.
            return Object.entries(local).every(
              ([k, v]) =>
                v === undefined || ['projectTrust', 'server', 'profileMemory', 'cache', 'review', 'modes'].includes(k),
            )
              ? local
              : undefined;
          }),
        ),
      );
      return parsed ?? local ?? configFromText(text, file);
    },
  } satisfies ConfigEngine;
});
