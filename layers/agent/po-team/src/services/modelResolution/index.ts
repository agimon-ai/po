/** Adapt the live Team registry to the shared model resolver. */
import type { ModelInfo as AvailableModelInfo } from '../modelInfo';

export {
  PROVIDER_SEPARATOR,
  fuzzyResolveModel,
  normalizeModelSegment,
  resolveModelCandidate,
} from '@agimon-ai/po-agent/modelFallback';
export type { AvailableModelInfo };

interface ModelRegistryLike<TModel extends { provider: string; id: string }> {
  getAvailable(): TModel[];
  hasConfiguredAuth(model: TModel): boolean;
}

/** Return only models the live host can authenticate, in registry order. */
export function authenticatedModelInfos<TModel extends { provider: string; id: string }>(
  registry: ModelRegistryLike<TModel>,
): AvailableModelInfo[] {
  return registry
    .getAvailable()
    .filter((model) => registry.hasConfiguredAuth(model))
    .map((model) => ({ provider: model.provider, id: model.id, fullId: `${model.provider}/${model.id}` }));
}
