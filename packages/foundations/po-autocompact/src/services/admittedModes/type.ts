import type { AutocompactModeConfig, DeepReadonly, PlanningModeConfig } from '@agimon-ai/po-config';

/** The part of the Po config's `modes` that autocompact reads: its own keys and the planning ones it falls back to. */
export interface AutocompactModes {
  readonly autocompact?: DeepReadonly<AutocompactModeConfig>;
  readonly planning?: DeepReadonly<PlanningModeConfig>;
}

/**
 * Reads the modes the host admitted for this session, afresh on every call so a replaced snapshot is seen at once.
 * Throws while none is available; undefined means the admitted config sets no modes at all.
 */
export type AdmittedModes = () => AutocompactModes | undefined;
