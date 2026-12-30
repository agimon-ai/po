export interface ModelCandidateOptions {
  /**
   * Turns a trimmed, non-empty configured name into a canonical model reference, or `undefined`
   * when it names nothing. Defaults to returning the name unchanged.
   */
  readonly normalize?: (model: string) => string | undefined;
  /** Called with each normalized fallback (never the primary) before it is added. */
  readonly onFallback?: (model: string) => void;
}

export interface SelectAvailableModelOptions extends Pick<ModelCandidateOptions, 'normalize'> {
  /** The catalog identity of a candidate, for example with a thinking suffix removed. Defaults to the candidate. */
  readonly baseModel?: (model: string) => string;
}

export interface CatalogModel {
  readonly provider: string;
  readonly id: string;
}

export interface AvailableModelCandidate {
  readonly model: string;
  readonly thinking?: string;
  readonly tool?: string;
  readonly allowHyphenThinking?: boolean;
}
