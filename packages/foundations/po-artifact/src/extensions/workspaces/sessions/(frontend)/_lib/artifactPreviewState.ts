import { ArtifactReadError } from '../../../../../dataTypes/artifactPreviewErrors';
import type { ArtifactItem } from '../../../../../types/artifacts';

/** Builds the error from a failed generated-client call: its status and the `code` the route may send. */
export function artifactReadError(result: { status: number; error: string; data: unknown }, fallback: string) {
  const code =
    typeof result.data === 'object' && result.data !== null && 'code' in result.data
      ? String((result.data as { code: unknown }).code)
      : undefined;
  return new ArtifactReadError({ message: result.error || fallback, status: result.status, code: code });
}

export type ArtifactPreviewState = 'folder' | 'missing' | 'denied' | 'offline' | 'failed';

/** What a failed read's status means. Anything unrecognised is a real failure. */
export function statusState(status: number): ArtifactPreviewState {
  if (status === 404) return 'missing';
  if (status === 403) return 'denied';
  // 0: the transport never answered. 502/503: the relay or host is not there.
  if (status === 0 || status === 502 || status === 503) return 'offline';
  return 'failed';
}

/** What a failed preview read means to the person. Anything unrecognised is a real failure. */
export function artifactPreviewState(error: unknown): ArtifactPreviewState {
  if (!(error instanceof ArtifactReadError)) return 'failed';
  if (error.code === 'folder') return 'folder';
  return statusState(error.status);
}

/** A link like `canvas/approved/` names a folder; the server takes the path without the trailing slash. */
export function artifactRequestPath(path: string): string {
  return path.replace(/\/+$/u, '');
}

/** The listed files under a folder, so a folder link can say what it holds before asking the server. */
export function folderItems(items: readonly ArtifactItem[], path: string): readonly ArtifactItem[] {
  const prefix = `${artifactRequestPath(path)}/`;
  return items.filter((item) => item.path.startsWith(prefix));
}

type Translate = (key: string, fallback: string, values?: Record<string, string>) => string;

/** One copy for web and phone: outcome first, calm unless it really failed, never "deleted". */
export function artifactStateCopy(
  state: ArtifactPreviewState,
  path: string,
  /** Listed files inside a folder; undefined where the scope lists nothing, such as temporary files. */
  fileCount: number | undefined,
  t: Translate,
): { title: string; description: string } {
  const name = artifactRequestPath(path).split('/').at(-1) || path;
  switch (state) {
    case 'folder':
      return {
        title: t('artifact.state.folder', 'This is a folder'),
        description:
          fileCount === undefined
            ? t('artifact.state.folderUnlisted', 'Open a file inside {name} to see it.', { name })
            : fileCount === 0
              ? t('artifact.state.folderEmpty', '{name} has no files yet.', { name })
              : fileCount === 1
                ? t('artifact.state.folderOne', '{name} holds 1 file.', { name })
                : t('artifact.state.folderMany', '{name} holds {count} files.', { name, count: String(fileCount) }),
      };
    case 'missing':
      return {
        title: t('artifact.state.missing', 'File not found'),
        description: t('artifact.state.missingDetail', 'Po could not find {name}. It may have been moved or renamed.', {
          name,
        }),
      };
    case 'denied':
      return {
        title: t('artifact.state.denied', "This file can't be opened here"),
        description: t('artifact.state.deniedDetail', 'Po keeps it private to where it was made.'),
      };
    case 'offline':
      return {
        title: t('artifact.state.offline', "This session's computer is offline"),
        description: t('artifact.state.offlineDetail', 'The file opens again when the computer reconnects.'),
      };
    case 'failed':
      return {
        title: t('artifact.state.failed', "Couldn't load this file"),
        description: t('artifact.state.failedDetail', "Po couldn't read it just now. Your other files are fine."),
      };
  }
}

/** A whole list that did not load: the person's files are not at risk, so the copy says so. */
export function artifactListCopy(state: ArtifactPreviewState, t: Translate): string {
  if (state === 'offline') return t('artifact.state.offline', "This session's computer is offline");
  if (state === 'denied') return t('artifact.state.listDenied', "You can't see these files here");
  return t('artifact.state.listFailed', "Couldn't load files. Your files are safe.");
}

/** A refused move: a clash names the file and the space; nothing was moved either way. */
export function moveFailureCopy(error: unknown, name: string, space: string, t: Translate): string {
  if (error instanceof ArtifactReadError && error.status === 409)
    return t('artifact.ui.moveClash', 'A file named {name} is already in {space}. Nothing was moved.', { name, space });
  if (artifactPreviewState(error) === 'offline')
    return t('artifact.state.offline', "This session's computer is offline");
  return t('artifact.ui.moveFailed', "Po couldn't move this file. Try again.");
}

/** A finished move: a partial one says the session kept its copy, so the open preview is still the file. */
export function moveNoticeCopy(notice: { path: string; space: string; partial: boolean }, t: Translate): string {
  const name = notice.path.split('/').at(-1) ?? notice.path;
  return notice.partial
    ? t('artifact.ui.partialMove', '{name} is in {space}. The session copy was kept.', { name, space: notice.space })
    : t('artifact.ui.movedNotice', 'Moved {name} to {space}.', { name, space: notice.space });
}

export function revealFailureCopy(error: unknown, t: Translate): string {
  if (error instanceof ArtifactReadError) {
    if (error.status === 404)
      return t('artifact.ui.revealMissing', 'This file could not be found. It may have been moved or renamed.');
    if (error.status === 403) return t('artifact.ui.revealDenied', 'This file cannot be revealed in the file browser.');
    if (error.status === 0 || error.status === 502 || error.status === 503)
      return t('artifact.ui.revealUnavailable', 'Desktop reveal is unavailable right now.');
  }
  return t('artifact.ui.revealFailed', "Po couldn't reveal this file. Try again.");
}

export function shareFailureCopy(error: unknown, t: Translate): string {
  if (error instanceof ArtifactReadError) {
    if (error.code === 'remote_off')
      return t('artifact.ui.shareRemoteOff', 'Turn on Remote Access on the host to create a link.');
    if (error.code === 'quota_exceeded' || error.status === 429)
      return t('artifact.ui.shareQuota', 'This session already has too many active share links. Try again later.');
    if (error.status === 413)
      return t('artifact.ui.shareTooLarge', 'This file is too large to share via temporary link.');
    if (error.status === 404)
      return t('artifact.ui.shareMissing', 'This file could not be found. It may have been moved or renamed.');
    if (error.status === 403) return t('artifact.ui.shareDenied', 'This file cannot be shared with a temporary link.');
    if (error.status === 0 || error.status === 502 || error.status === 503)
      return t('artifact.ui.shareUnavailable', 'Temporary link sharing is unavailable right now.');
  }
  return t('artifact.ui.shareFailed', "Po couldn't create a temporary link. Try again.");
}

export function formatShareExpiry(expiresAt: number): string {
  return new Date(expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
