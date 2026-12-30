import { VIDEO_ARTIFACT_PREFIX, type VideoEditorErrorCode } from '../../../../../../types/videoEditor';

/** What the person can do about a failure. */
export type VideoAction = 'askPo' | 'checkAgain' | 'tryAgain' | 'render';

/** A refusal code, a lost connection, or anything else the API said. */
export type VideoCause = VideoEditorErrorCode | 'lost_connection' | 'other';

export interface VideoFailure {
  cause: VideoCause;
  /** The API's own words; empty when it sent none. */
  reason: string;
  actions: readonly VideoAction[];
  suggestedName?: string;
}

const ACTIONS: Record<VideoCause, readonly VideoAction[]> = {
  missing_index_html: ['askPo', 'checkAgain'],
  composition_at_root: ['askPo', 'checkAgain'],
  render_failed: ['tryAgain', 'askPo'],
  studio_unavailable: ['tryAgain'],
  not_found: [],
  not_available: [],
  remote_browser: ['render'],
  asset_conflict: [],
  unsupported_media: [],
  asset_too_large: [],
  project_exists: [],
  invalid_title: [],
  project_incomplete: ['askPo'],
  scaffold_disabled: [],
  lost_connection: ['tryAgain'],
  other: ['tryAgain'],
};

/**
 * One map from an unanswered or refused call to its cause and actions, for preview, render start, status and cancel.
 * The caller checks its own abort first: an aborted call is not a lost connection.
 */
export function videoFailure(result: { status: number; error: string; data?: unknown }): VideoFailure {
  const data =
    typeof result.data === 'object' && result.data !== null ? (result.data as Record<string, unknown>) : null;
  const code = data?.code;
  const suggestedName = typeof data?.suggestedName === 'string' ? data.suggestedName : undefined;
  const cause: VideoCause =
    result.status === 0 || result.status === 502
      ? 'lost_connection'
      : typeof code === 'string' && code in ACTIONS
        ? (code as VideoCause)
        : 'other';
  return { cause, reason: result.error, actions: ACTIONS[cause], ...(suggestedName ? { suggestedName } : {}) };
}

/** A render's own failure, as the job stored it. */
export function renderJobFailure(error: { error: string; code?: VideoEditorErrorCode } | undefined): VideoFailure {
  return videoFailure({ status: 500, error: error?.error ?? '', data: error });
}

/** Author plays media up to this size; restated because a browser plugin may not import po-author. */
export const MAX_PLAYABLE_BYTES = 128 * 1024 * 1024;

/** Where a render landed, as the receipt names it. */
export function renderLocation(path: string): { shown: string; artifact: boolean } {
  const artifact = path.startsWith(VIDEO_ARTIFACT_PREFIX);
  return { shown: artifact ? path.slice(VIDEO_ARTIFACT_PREFIX.length) : path, artifact };
}

/** The composition's folder, as the person reads it: no `artifact:` scheme, no file name. */
export function compositionFolder(path: string): string {
  const { shown } = renderLocation(path);
  const slash = shown.lastIndexOf('/');
  return slash < 0 ? shown : shown.slice(0, slash);
}

/** `m:ss`, for a render's elapsed time. */
export function formatElapsed(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** Whole megabytes, at least 1. */
export function formatMegabytes(bytes: number): number {
  return Math.max(1, Math.round(bytes / (1024 * 1024)));
}

/** Studio opens only when it is a loopback page on the same origin and port as the validated preview. */
export function sameStudioOrigin(studioUrl: string, previewUrl: string): boolean {
  try {
    const studio = new URL(studioUrl);
    return studio.protocol === 'http:' && studio.origin === new URL(previewUrl).origin;
  } catch {
    return false;
  }
}
