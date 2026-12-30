import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { HYPERFRAMES_SUFFIX } from '../../constants/videoEditor';
import type {
  VideoAssetsResult,
  VideoCreateProjectInput,
  VideoCreateProjectResult,
  VideoEditorContext,
  VideoEditorStudioView,
  VideoFrame,
  VideoFrameInput,
  VideoImportAssetInput,
  VideoImportAssetResult,
  VideoLintResult,
  VideoRenderInput,
  VideoRenderJob,
  VideoRenderJobInput,
  VideoRenderResult,
  VideoStillsInput,
  VideoStillsResult,
  VideoTheme,
} from '../../types/videoEditor';

export const PO_VIDEO_EDITOR_SERVICE = 'po/video-editor';

/** Case-insensitive match for HyperFrames composition paths without altering the filename on disk. */
export function isHyperframesPath(path: string): boolean {
  return path.toLowerCase().endsWith(HYPERFRAMES_SUFFIX);
}

export interface VideoEditorStatus {
  sessionId: string;
  state: 'ready';
  studios: VideoEditorStudioView[];
}

export interface PoVideoEditorService {
  status(signal?: AbortSignal): VideoEditorStatus;
  /** Starts or reuses this session's Studio for the composition's folder and reads its review state. */
  context(input: { path: string }, signal?: AbortSignal): Promise<VideoEditorContext>;
  /** Renders the frame at `timeSeconds`, the evidence behind a stage annotation. */
  frame(input: VideoFrameInput, signal?: AbortSignal): Promise<VideoFrame>;
  /** Studio's lint findings for the composition's folder. Strictly read-only. */
  lint(input: { path: string }, signal?: AbortSignal): Promise<VideoLintResult>;
  /** Renders the composition to MP4 in `<folder>/renders/` and waits for it. Aborting cancels the job. */
  render(input: VideoRenderInput, signal?: AbortSignal): Promise<VideoRenderResult>;
  /**
   * Starts a host-owned render and returns at once. Preflight refusals throw. The same `jobId`, or any render of this
   * composition still running, returns the stored job instead of starting another.
   */
  startRender(input: VideoRenderJobInput, signal?: AbortSignal): Promise<VideoRenderJob>;
  /** The composition's last render this session, or null. */
  renderStatus(input: { path: string }, signal?: AbortSignal): Promise<VideoRenderJob | null>;
  /** Cancels the render only while `jobId` still names it; returns the job as it now stands, or null. */
  cancelRender(input: VideoRenderJobInput, signal?: AbortSignal): Promise<VideoRenderJob | null>;
  /** Creates a new HyperFrames video project in Session artifacts via the effective `video-editor` scaffold set. */
  createProject(input: VideoCreateProjectInput, signal?: AbortSignal): Promise<VideoCreateProjectResult>;
  /** Writes PNGs of the given frames to `<folder>/stills/`, overwriting earlier stills of the same frames. */
  stills(input: VideoStillsInput, signal?: AbortSignal): Promise<VideoStillsResult>;
  /** Lists `assets/` media and `renders/` MP4s newest-first (capped at 200 each) plus `sourceSha256` without starting Studio. */
  listAssets(input: { path: string }, signal?: AbortSignal): Promise<VideoAssetsResult>;
  /** Copies an admitted session artifact or workspace media file into `<folder>/assets/<name>` without overwriting or starting Studio. */
  importAsset(input: VideoImportAssetInput, signal?: AbortSignal): Promise<VideoImportAssetResult>;
  /** Copies the workspace's theme stylesheet to `<folder>/theme/theme.css`; null when the workspace sets none. */
  theme(input: { path: string }, signal?: AbortSignal): Promise<VideoTheme | null>;
  stop(input: { path: string }, signal?: AbortSignal): Promise<{ stopped: boolean }>;
}

/** Session-scope contract: this session's video editor, bound by the session root. */
export const PO_VIDEO_EDITOR_CONTRACT = defineServiceContract<PoVideoEditorService>()(PO_VIDEO_EDITOR_SERVICE, {
  scope: 'session',
  description:
    "This session's HyperFrames video editor: Studio context, frames, lint, renders, stills, assets and themes.",
});
