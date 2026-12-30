import type { PoImprovementTarget } from '@agimon-ai/po-core/help';

/** Who writes a target: po-config owned files, or the injected filesystem for files without an owning writer. */
export type ImprovementWriter = 'po-config' | 'fs';

/** A proposal's target, confined to the session's config root. */
export interface ImprovementLocation {
  readonly target: PoImprovementTarget;
  /** Normalised path relative to the config root. */
  readonly path: string;
  readonly writer: ImprovementWriter;
}
