import { t } from '@agimon-ai/po-core/web';
import { fileAssetPath, rangedFileBlob } from '@agimon-ai/po-web-components';

import { api } from '../../../../../../generated/client';
import { MAX_CONTENT_BYTES, MAX_RANGED_VIDEO_BYTES } from '../../../../../schemas/fileLimits';
import type {
  ArtifactActions,
  ArtifactMoveResult,
  ArtifactPreview,
  ArtifactScope,
  ArtifactShareResult,
} from '../../../../../types/artifacts';
import { imagePreviewQuery } from './apiContracts';
import { artifactReadError, statusState } from './artifactPreviewState';
import { artifacts } from './artifactsStore';
import { parseArtifactSnapshot, type ArtifactView } from './artifactView';

export async function refreshArtifacts(sessionId: string, signal: AbortSignal, live = false): Promise<void> {
  if (!Object.hasOwn(artifacts.store.state, sessionId)) artifacts.update(sessionId, (state) => ({ ...state }));
  const before = artifacts.select(artifacts.store.state, sessionId);
  try {
    const result = await api.session(sessionId).list({ signal });
    if (signal.aborted || !Object.hasOwn(artifacts.store.state, sessionId)) return;
    if (!result.ok && (result.status === 401 || result.status === 403)) {
      artifacts.update(sessionId, () => ({ items: [], loaded: true, errorState: 'denied' }));
      return;
    }
    if (artifacts.select(artifacts.store.state, sessionId) !== before) {
      if (live) return refreshArtifacts(sessionId, signal, true);
      return;
    }
    const snapshot = result.ok ? parseArtifactSnapshot(result.data) : null;
    artifacts.update(sessionId, () =>
      snapshot
        ? { ...snapshot, loaded: true }
        : { ...before, loaded: true, errorState: result.ok ? 'failed' : statusState(result.status) },
    );
  } catch {
    if (!signal.aborted && artifacts.select(artifacts.store.state, sessionId) === before)
      artifacts.update(sessionId, () => ({ ...before, loaded: true, errorState: 'failed' }));
  }
}

export async function fetchArtifacts(
  sessionId: string,
  signal: AbortSignal,
  scope: ArtifactScope = 'artifacts',
): Promise<ArtifactView> {
  const result = await api.session(sessionId).list({
    ...(scope !== 'artifacts' ? { query: { scope } } : {}),
    signal,
  });
  if (!result.ok) throw artifactReadError(result, t('artifact.error.filesLoad', 'Files could not be loaded.'));
  const snapshot = parseArtifactSnapshot(result.data);
  if (!snapshot) throw new Error(t('artifact.error.invalidFiles', 'The session returned an invalid file list.'));
  return snapshot;
}

export async function fetchArtifactPreview(
  sessionId: string,
  path: string,
  signal: AbortSignal,
  scope: ArtifactScope = 'artifacts',
): Promise<ArtifactPreview> {
  const result = await api.session(sessionId).preview({
    query: { path, ...(scope !== 'artifacts' ? { scope } : {}) },
    signal,
  });
  if (!result.ok) throw artifactReadError(result, t('artifact.error.artifactRead', 'This artifact could not be read.'));
  const preview = result.data;
  if (
    !preview ||
    typeof preview.path !== 'string' ||
    typeof preview.content !== 'string' ||
    typeof preview.mimeType !== 'string'
  )
    throw new Error(t('artifact.error.noArtifact', 'The session answered with no artifact.'));
  return preview;
}

/** Generated raw calls keep media and Markdown asset reads on the sealed artifact transport. */
export async function artifactBlob(
  sessionId: string,
  path: string,
  signal?: AbortSignal,
  scope: ArtifactScope = 'artifacts',
): Promise<Blob> {
  const session = api.session(sessionId);
  const query = { path, ...imagePreviewQuery(path), ...(scope !== 'artifacts' ? { scope } : {}) };
  const result = await session.content({ query, ...(signal ? { signal } : {}) });
  if (result.ok) return result.response.blob();
  if (result.status !== 413)
    throw artifactReadError(result, t('artifact.error.artifactLoad', 'This artifact could not be loaded.'));
  // Videos past the download cap are served only in bounded ranges of one version of the file.
  return rangedFileBlob(
    async (headers, signal) => {
      const part = await session.content({ query, headers, signal });
      if (!part.ok)
        throw artifactReadError(part, t('artifact.error.artifactLoad', 'This artifact could not be loaded.'));
      return part.response;
    },
    MAX_CONTENT_BYTES,
    MAX_RANGED_VIDEO_BYTES,
    signal ?? new AbortController().signal,
  );
}

export async function loadArtifactImage(
  sessionId: string,
  documentPath: string,
  imagePath: string,
  scope: ArtifactScope = 'artifacts',
) {
  const path = fileAssetPath(documentPath, imagePath);
  const blob = await artifactBlob(sessionId, path, undefined, scope);
  if (!blob.type.startsWith('image/'))
    throw new Error(t('artifact.error.assetImage', 'This artifact asset is not an image.'));
  const url = URL.createObjectURL(blob);
  return { url, dispose: () => URL.revokeObjectURL(url), path };
}

/** Moves one session artifact into a space, Personal unless named. A name clash is refused (409) and nothing changes. */
export async function moveArtifactToSpace(
  sessionId: string,
  path: string,
  space?: string,
): Promise<ArtifactMoveResult> {
  const result = await api.session(sessionId).move({ body: { path, ...(space === undefined ? {} : { space }) } });
  if (!result.ok) throw artifactReadError(result, t('artifact.error.artifactMove', 'The artifact could not be moved.'));
  return result.data;
}

export async function fetchArtifactActions(sessionId: string, signal: AbortSignal): Promise<ArtifactActions> {
  try {
    const result = await api.session(sessionId).actions({ signal });
    if (!result.ok || typeof result.data !== 'object' || result.data === null) return { reveal: false, share: false };
    return {
      reveal: result.data.reveal === true,
      share: result.data.share === true,
    };
  } catch {
    return { reveal: false, share: false };
  }
}

export async function revealArtifact(sessionId: string, path: string, signal?: AbortSignal): Promise<void> {
  const result = await api.session(sessionId).reveal({ body: { path }, ...(signal ? { signal } : {}) });
  if (!result.ok)
    throw artifactReadError(result, t('artifact.error.artifactReveal', 'The artifact could not be revealed.'));
}

export async function shareArtifact(
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<ArtifactShareResult> {
  const result = await api.session(sessionId).share({ body: { path }, ...(signal ? { signal } : {}) });
  if (!result.ok)
    throw artifactReadError(result, t('artifact.error.artifactShare', 'Could not create a temporary link.'));
  const data = result.data;
  if (
    !data ||
    typeof data.url !== 'string' ||
    typeof data.expiresAt !== 'number' ||
    typeof data.maxDownloads !== 'number'
  )
    throw new Error(t('artifact.error.invalidShare', 'The session returned an invalid share link.'));
  return data;
}
