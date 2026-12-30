export type {
  AvailableModelCandidate,
  CatalogModel,
  ModelCandidateOptions,
  SelectAvailableModelOptions,
} from '../services/modelFallback/type';
export {
  THINKING_LEVELS,
  type ThinkingLevel,
  PROVIDER_SEPARATOR,
  splitKnownThinkingSuffix,
  normalizeModelSegment,
  fuzzyResolveModel,
  resolveModelCandidate,
  resolveAvailableModelCandidate,
  resolveAvailableModelCandidates,
  buildModelCandidates,
  isRetryableModelFailure,
  classifyModelFailure,
  type ModelFailureKind,
  selectAvailableModel,
} from '../services/modelFallback';
