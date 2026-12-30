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

export interface AuthorPreviewSelection {
  appPath: string;
  storyExport: string;
  snapshot?: boolean;
}

export interface AuthorPreviewActionSource {
  path: string;
  hasUnsavedChanges: boolean;
  kind?: string;
  revision?: number;
  sourceSha256?: string;
  preview?: AuthorPreviewSelection;
}

export interface AuthorPreviewAnnotationLocation {
  mode: 'region' | 'point';
  /** Feedback-only normalized location mark, never an editable source region. */
  stroke?: readonly { x: number; y: number }[];
  point: { x: number; y: number };
  rect?: { x: number; y: number; width: number; height: number };
}

export interface AuthorPreviewDisplayedAnnotation extends AuthorPreviewAnnotationLocation {
  ordinal: number;
  timeSeconds?: number;
  scroll?: { x: number; y: number };
}

/** Browser-safe identity retained with an immutable story-preview capture. */
export interface AuthorStoryPreviewIdentity {
  version: 1;
  provider: string;
  projectPath: string;
  storyPath: string;
  storyExport: string;
  buildRevision: string;
  viewport: { width: number; height: number };
  sources: readonly { path: string; sha256: string }[];
}

export interface AuthorStoryPreviewAnnotationCandidate extends AuthorPreviewAnnotationLocation {
  preview: AuthorStoryPreviewIdentity;
  evidence: Blob;
  thumbnailUrl: string;
  /** The rendered element under a live mark, reported by the sandboxed story. Evidence for the agent, never authority. */
  element?: { selector: string; tag: string };
  /** The text under a live mark, shown to the agent with the feedback. */
  quote?: string;
  /** The live frame's scroll offset in CSS pixels when the mark was made. */
  scroll?: { x: number; y: number };
}

export interface AuthorCanvasPanelProps extends WebPluginSlotProps {
  source: AuthorPreviewActionSource;
  activeTool?: 'select' | 'mark' | 'comment' | 'draw' | 'pan';
  displayedAnnotations?: readonly AuthorPreviewDisplayedAnnotation[];
  pendingCandidate?: boolean;
  // Author's prop also takes timed and cell candidates; this canvas only sends story ones.
  onAnnotationCandidate?: (candidate: AuthorStoryPreviewAnnotationCandidate) => void;
  /** Set by Author versions that accept story candidates carrying live HTML `element`, `quote`, and `scroll`. */
  htmlAnnotations?: true;
}

export interface AuthorCanvasTypeContribution {
  version: 1;
  type: string;
  match(path: string): boolean;
  tools: readonly AuthorCanvasTypeTool[];
  panel?: ComponentType<AuthorCanvasPanelProps>;
}
