import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import type { ComponentType } from 'react';

/*
 * The parts of Author's `author.canvas-type` slot this plugin uses. Web plugins never import each
 * other, so these mirror `@agimon-ai/po-author`'s `authorCanvasType.ts` and `authorPreview.ts`.
 */

export interface AuthorCanvasTypeTarget {
  sessionId: string;
  path: string;
}

export interface AuthorCanvasTypeTool {
  name: string;
  label?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute(input: unknown, signal: AbortSignal, target: AuthorCanvasTypeTarget): Promise<unknown>;
}

export interface AuthorCellRange {
  sheet: string;
  /** A1 reference such as `B5` or `B5:D5`. */
  range: string;
}

export interface AuthorCellAnnotationCandidate {
  mode: 'region' | 'point';
  cell: AuthorCellRange;
  quote?: string;
  viewport: { width: number; height: number };
}

export interface AuthorCanvasPanelProps extends WebPluginSlotProps {
  source: { path: string; hasUnsavedChanges: boolean };
  activeTool?: 'select' | 'mark' | 'comment' | 'draw' | 'pan';
  pendingCandidate?: boolean;
  /** Set by Author versions that accept cell candidates. */
  cellAnnotations?: true;
  displayedCells?: readonly (AuthorCellRange & { ordinal: number; mode: 'region' | 'point' })[];
  // Author's prop also takes story and timed candidates; this canvas only sends cell ones.
  onAnnotationCandidate?: (candidate: AuthorCellAnnotationCandidate) => void;
}

export interface AuthorCanvasTypeContribution {
  version: 1;
  type: string;
  match(path: string): boolean;
  tools: readonly AuthorCanvasTypeTool[];
  panel?: ComponentType<AuthorCanvasPanelProps>;
}
