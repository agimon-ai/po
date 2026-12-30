import type { IConfigMerger, VibeLintConfig } from '../../types/vibeLint';

export interface BoundaryPlan {
  readonly glob: string;
  /** Absent for static patterns, -1 for unsupported multiple variables. */
  readonly segment?: number;
}

export interface WorkspaceEngine {
  readonly merger: IConfigMerger;
  readonly prepareDocument: (text: string) => VibeLintConfig;
  boundary(pattern: string): BoundaryPlan;
}
