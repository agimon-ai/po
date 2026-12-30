import type { SlotDeclaration, TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import type { ComponentType } from 'react';

export interface AuthorPreviewSelection {
  appPath: string;
  storyExport: string;
  snapshot?: boolean;
}

export interface AuthorOpenSourceAction {
  version: 1;
  createTab(input: { sessionId: string; path: string; preview?: AuthorPreviewSelection }): TransientTab;
  createCanvasTab?(
    /** reveal opens the canvas scrolled to and highlighting that 1-based line. */
    input: { sessionId: string; path: string; reveal?: { line: number; column?: number } },
    slotData: WebPluginSlotProps['slotData'],
  ): TransientTab | undefined;
  /** Opens immutable inline bytes for feedback without reading or writing a source file. */
  createImageTab?(input: { sessionId: string; data: string; mimeType: string; title: string }): Promise<TransientTab>;
  /** Emits the current focused path immediately, then only when it changes. Release on unmount. */
  watchFocusedPath?: (sessionId: string, onChange: (path: string | undefined) => void) => () => void;
  /** Resolves once the authorized document loads for editing, or fails on refusal, read-only, or abort. */
  confirmDocumentLoad?: (input: {
    sessionId: string;
    path: string;
    signal?: AbortSignal;
  }) => Promise<{ ok: boolean; reason?: string }>;
}

export function parseAuthorOpenSourceAction(input: unknown): AuthorOpenSourceAction | null {
  if (typeof input !== 'object' || input === null) return null;
  const candidate = input as Record<string, unknown>;
  if (candidate.watchFocusedPath !== undefined && typeof candidate.watchFocusedPath !== 'function') return null;
  if (candidate.createCanvasTab !== undefined && typeof candidate.createCanvasTab !== 'function') return null;
  if (candidate.createImageTab !== undefined && typeof candidate.createImageTab !== 'function') return null;
  if (candidate.confirmDocumentLoad !== undefined && typeof candidate.confirmDocumentLoad !== 'function') return null;
  return candidate.version === 1 && typeof candidate.createTab === 'function'
    ? (candidate as unknown as AuthorOpenSourceAction)
    : null;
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
  /** Set on timed annotations: the moment of the canvas they mark. */
  timeSeconds?: number;
  /** Set on live HTML marks: the page scroll when marked, so the canvas can keep the mark on its content. */
  scroll?: { x: number; y: number };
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

/** A mark on one frame of a timed canvas, such as a video composition. Author keeps it as a video-time anchor. */
export interface AuthorTimedPreviewAnnotationCandidate extends AuthorPreviewAnnotationLocation {
  timeSeconds: number;
  frame?: number;
  /** The frame's native size; `point` and `rect` are normalized to it. */
  intrinsicWidth: number;
  intrinsicHeight: number;
  /** The on-screen size the mark was drawn at. */
  viewport: { width: number; height: number };
  evidence: Blob;
  thumbnailUrl: string;
}

/** A cell or range on a grid canvas, such as a spreadsheet sheet. */
export interface AuthorPreviewCellRange {
  sheet: string;
  /** A1 reference: one cell such as `B5`, or a range such as `B5:D5`. */
  range: string;
}

/** A mark on a grid canvas. Author keeps it as a cell anchor, so the agent reads `Sheet!B5:D5`. */
export interface AuthorCellPreviewAnnotationCandidate {
  mode: 'region' | 'point';
  cell: AuthorPreviewCellRange;
  /** The text under the mark, shown to the agent with the feedback. */
  quote?: string;
  viewport: { width: number; height: number };
}

export type AuthorPreviewAnnotationCandidate =
  | AuthorStoryPreviewAnnotationCandidate
  | AuthorTimedPreviewAnnotationCandidate
  | AuthorCellPreviewAnnotationCandidate;

export interface AuthorPreviewPanelProps extends WebPluginSlotProps {
  source: AuthorPreviewActionSource;
  activeTool?: 'select' | 'mark' | 'comment' | 'draw' | 'pan';
  displayedAnnotations?: readonly AuthorPreviewDisplayedAnnotation[];
  pendingCandidate?: boolean;
  onAnnotationCandidate?: (candidate: AuthorPreviewAnnotationCandidate) => void;
  /** Set when `onAnnotationCandidate` accepts timed candidates. Earlier Author versions take story-preview ones only. */
  timedAnnotations?: true;
  /** A timed annotation in the Feedback rail asked to show its moment. A new `sequence` is a new request. */
  seekRequest?: { timeSeconds: number; sequence: number };
  /** Set when `onAnnotationCandidate` accepts cell candidates. */
  cellAnnotations?: true;
  /** Set when `onAnnotationCandidate` accepts story candidates carrying live HTML `element`, `quote`, and `scroll`. */
  htmlAnnotations?: true;
  /** Unsent cell annotations on this canvas, numbered as in the Feedback rail. */
  displayedCells?: readonly (AuthorPreviewCellRange & { ordinal: number; mode: 'region' | 'point' })[];
  /** The panel saw the source file change on disk without an Author save. Author follows it, or asks first. */
  onSourceChanged?: () => void;
}

export interface AuthorPreviewAction {
  version: 1;
  label: string;
  detail?: string;
  createTab(input: { source?: AuthorPreviewActionSource }): TransientTab;
  supportsSource?: (source: AuthorPreviewActionSource) => boolean;
  embeddedPanel?: ComponentType<AuthorPreviewPanelProps>;
}

export function parseAuthorPreviewAction(input: unknown): AuthorPreviewAction | null {
  if (typeof input !== 'object' || input === null) return null;
  const candidate = input as Record<string, unknown>;
  if (candidate.version !== 1 || typeof candidate.label !== 'string' || candidate.label.trim() === '') return null;
  if (candidate.detail !== undefined && typeof candidate.detail !== 'string') return null;
  if (typeof candidate.createTab !== 'function') return null;
  if (candidate.supportsSource !== undefined && typeof candidate.supportsSource !== 'function') return null;
  if (candidate.embeddedPanel !== undefined && typeof candidate.embeddedPanel !== 'function') return null;
  return candidate as unknown as AuthorPreviewAction;
}

export const authorPreviewActionSlot: SlotDeclaration<AuthorPreviewAction> = {
  slot: 'author.preview-action',
  description: "Offer preview launchers or embedded preview panels for Author's focused source.",
  parse: parseAuthorPreviewAction,
};

export interface AuthorStoryPreviewSource {
  path: string;
  sha256: string;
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
  sources: readonly AuthorStoryPreviewSource[];
}
