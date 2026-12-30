export { HYPERFRAMES_CANVAS_TYPE, HYPERFRAMES_SUFFIX, VIDEO_ARTIFACT_PREFIX } from '../constants/videoEditor';
/** Why the video editor refused; the panel maps each code to its copy and actions. */
export type VideoEditorErrorCode =
  | 'missing_index_html'
  | 'composition_at_root'
  | 'not_found'
  | 'not_available'
  | 'render_failed'
  | 'studio_unavailable'
  | 'remote_browser'
  | 'asset_conflict'
  | 'unsupported_media'
  | 'asset_too_large'
  | 'project_exists'
  | 'invalid_title'
  | 'project_incomplete'
  | 'scaffold_disabled';

/** The API's error body. */
export interface VideoEditorErrorBody {
  error: string;
  code?: VideoEditorErrorCode;
  suggestedName?: string;
}
export interface VideoEditorStudioView {
  path: string;
  projectId: string;
  studioUrl: string;
}

/** One timed element read from the composition source: `data-start` plus `data-duration`. */
export interface VideoShot {
  id: string | null;
  label: string | null;
  start: number;
  duration: number;
}

export interface VideoTimeline {
  durationSeconds: number;
  fps: number;
  width: number | null;
  height: number | null;
  shots: VideoShot[];
}

export interface VideoEditorContext extends VideoEditorStudioView {
  /** The real-runtime preview page, served by Studio. */
  previewUrl: string;
  signature: string;
  /** SHA-256 of the composition HTML alone; changes only when the text Author shows changes. */
  sourceSha256: string;
  /** What the person selected in Studio, as Studio reports it. Untrusted page data. */
  selection: unknown;
  selectionUpdatedAt: string | null;
  timeline: VideoTimeline;
  /** `artifact:` URIs referenced in composition HTML that Studio cannot serve directly. */
  unresolvedMedia?: string[];
}

export interface VideoFrameInput {
  path: string;
  timeSeconds: number;
}

/** One frame at the composition's native size, rendered by Studio. */
export interface VideoFrame {
  data: Uint8Array<ArrayBuffer>;
  contentType: 'image/png';
}

/** One Studio lint finding. `file` is relative to the composition's folder. */
export interface VideoLintFinding {
  code: string;
  severity: string;
  message: string;
  fixHint: string | null;
  file: string | null;
}

export interface VideoLintResult {
  errors: number;
  warnings: number;
  findings: VideoLintFinding[];
}

export const VIDEO_RENDER_QUALITIES = ['draft', 'standard', 'high'] as const;
export type VideoRenderQuality = (typeof VIDEO_RENDER_QUALITIES)[number];

export interface VideoRenderInput {
  path: string;
  quality?: VideoRenderQuality;
}

/** A finished MP4 render of one composition. */
export interface VideoRenderResult {
  /** Workspace-relative path of the MP4, or `artifact:<relative>` under the artifact folder. */
  path: string;
  /** Studio's job name, which is also the MP4's file name without `.mp4`. */
  jobId: string;
  fps: number;
  /** Wall time of the render, in seconds. */
  seconds: number;
  bytes: number;
  /** Set when Studio lowered the whole mix to stay under its true-peak ceiling. */
  audioLoweredDb: number | null;
}

export type VideoRenderJobStatus =
  | 'rendering'
  | 'cancelling'
  | 'complete'
  | 'cancelled'
  | 'cancel_requested'
  | 'failed';

/** The host's render of one composition. It lives as long as the session, so a reload or another device reads it. */
export interface VideoRenderJob {
  /** The id the browser made for the press that started it. */
  jobId: string;
  path: string;
  status: VideoRenderJobStatus;
  startedAt: string;
  /** SHA-256 of the composition HTML recorded when the render started. */
  sourceSha256?: string;
  finishedAt?: string;
  result?: VideoRenderResult;
  error?: VideoEditorErrorBody;
}

export interface VideoRenderJobInput {
  path: string;
  jobId: string;
}

export interface VideoStillsInput {
  path: string;
  /** Frame numbers at the composition's fps. */
  frames: number[];
}

export interface VideoStill {
  frame: number;
  timeSeconds: number;
  /** Workspace-relative PNG path, `stills/frame-NNNNNN.png` beside the composition. */
  path: string;
}

export interface VideoStillsResult {
  fps: number;
  stills: VideoStill[];
}

/** The workspace's theme, staged beside a composition. Linking it is the author's choice. */
export interface VideoTheme {
  /** Workspace-relative stylesheet named by the workspace settings. */
  source: string;
  /** Workspace-relative copy beside the composition. */
  path: string;
  /** What the composition links: `<link rel="stylesheet" href="...">`. */
  href: string;
  /** Custom properties the stylesheet sets, first value wins. */
  variables: Record<string, string>;
}

export type VideoAssetKind = 'image' | 'video' | 'audio';

export interface VideoAssetItem {
  name: string;
  /** Composition-relative href, e.g. `assets/hero.png`. */
  href: string;
  /** Scoped path (`artifact:...` or workspace-relative). */
  path: string;
  kind: VideoAssetKind;
  size: number;
  updatedAt: string;
}

export interface VideoRenderListItem {
  name: string;
  /** Scoped path (`artifact:...` or workspace-relative). */
  path: string;
  size: number;
  updatedAt: string;
}

export interface VideoAssetsResult {
  path: string;
  sourceSha256: string;
  assets: VideoAssetItem[];
  assetsTruncated: boolean;
  renders: VideoRenderListItem[];
  rendersTruncated: boolean;
}

export interface VideoImportAssetInput {
  path: string;
  source: string;
  targetName?: string;
}

export type VideoImportAssetStatus = 'copied' | 'already_present' | 'already_in_project';

export interface VideoImportAssetResult {
  status: VideoImportAssetStatus;
  name: string;
  href: string;
  path: string;
  source: string;
  kind: VideoAssetKind;
  size: number;
}

export interface VideoCreateProjectInput {
  title: string;
}

export interface VideoCreateProjectResult {
  /** Scoped composition path, e.g. `artifact:videos/launch/launch.hyperframes.html`. */
  path: string;
  /** Folder path without scheme, e.g. `videos/launch`. */
  folder: string;
  slug: string;
  files: string[];
}
