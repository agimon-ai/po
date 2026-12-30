import { encodeBase64, t } from '@agimon-ai/po-core/native';
import { boundedFileSource, readMediaBytes, type BoundedFileSource } from '@agimon-ai/po-native-components';

import { api } from '../../../../../../generated/client.native';
import {
  imagePreviewQuery,
  MAX_INLINE_MEDIA_BYTES,
  parseArtifactActions,
  parseArtifactMoveResult,
  parseArtifactPreview,
  parseArtifactShareResult,
  parseArtifactSnapshot,
  resolveArtifactImageTarget,
  type ArtifactActions,
  type ArtifactMoveResult,
  type ArtifactPreview,
  type ArtifactScope,
  type ArtifactShareResult,
  type ArtifactView,
} from './apiContracts';
import { artifactPreviewState, artifactReadError } from './artifactPreviewState';
import { artifacts } from './artifactsStore.native';

/** Reads the list again into the store, unless a newer frame landed first; a failure keeps the list with its state. */
export async function refreshArtifacts(sessionId: string, signal: AbortSignal): Promise<void> {
  const before = artifacts.select(artifacts.store.state, sessionId);
  try {
    const next = await fetchArtifacts(sessionId, signal);
    if (!signal.aborted)
      artifacts.update(sessionId, (current) => (current === before ? { ...next, loaded: true } : current));
  } catch (error) {
    if (!signal.aborted)
      artifacts.update(sessionId, (current) =>
        current === before ? { ...current, loaded: true, errorState: artifactPreviewState(error) } : current,
      );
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
  if (!result.ok) throw artifactReadError(result, t('artifact.error.artifactsLoad', 'Artifacts could not be loaded.'));
  const snapshot = parseArtifactSnapshot(result.data);
  if (!snapshot)
    throw new Error(t('artifact.error.invalidArtifacts', 'The session returned an invalid artifact list.'));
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
  const preview = parseArtifactPreview(result.data);
  if (!preview)
    throw new Error(t('artifact.error.invalidPreview', 'The session returned an invalid artifact preview.'));
  return preview;
}

export async function fetchArtifactMedia(
  sessionId: string,
  path: string,
  signal: AbortSignal,
  scope: ArtifactScope = 'artifacts',
): Promise<{ data: string; mimeType: string }> {
  const media = await readMediaBytes(
    await artifactSource(sessionId, path, signal, scope, imagePreviewQuery(path)),
    MAX_INLINE_MEDIA_BYTES,
    signal,
  );
  return { data: encodeBase64(media.bytes), mimeType: media.mimeType };
}

/** Loads a relative or scoped (`artifact:`, `temporary:`) image inside a Markdown artifact preview. */
export async function loadArtifactImage(
  sessionId: string,
  documentPath: string,
  imagePath: string,
  scope: ArtifactScope = 'artifacts',
  signal?: AbortSignal,
): Promise<{ url: string; dispose(): void }> {
  const controller = new AbortController();
  const activeSignal = signal ?? controller.signal;
  const target = resolveArtifactImageTarget(documentPath, scope, imagePath);
  if (!target) throw new Error(t('artifact.error.assetImage', 'This artifact asset is not an image.'));
  const media = await fetchArtifactMedia(sessionId, target.path, activeSignal, target.scope);
  if (!media.mimeType.startsWith('image/'))
    throw new Error(t('artifact.error.assetImage', 'This artifact asset is not an image.'));
  return {
    url: `data:${media.mimeType};base64,${media.data}`,
    dispose: () => controller.abort(),
  };
}

/** The native host owns saving, with bounded version-checked reads supplied by this package. */
export async function prepareArtifactSave(
  sessionId: string,
  path: string,
  signal: AbortSignal,
  scope: ArtifactScope = 'artifacts',
): Promise<BoundedFileSource> {
  return artifactSource(sessionId, path, signal, scope, {});
}

async function artifactSource(
  sessionId: string,
  path: string,
  signal: AbortSignal,
  scope: ArtifactScope,
  variant: { preview?: string },
): Promise<BoundedFileSource> {
  return boundedFileSource(
    path,
    async (headers, signal) => {
      if (signal.aborted) throw new Error(t('artifact.error.cancelled', 'Download cancelled.'));
      const result = await api.session(sessionId).content({
        query: { path, ...variant, ...(scope !== 'artifacts' ? { scope } : {}) },
        headers,
        signal,
      });
      if (!result.ok && result.status !== 416)
        throw artifactReadError(result, t('artifact.error.artifactRead', 'This artifact could not be read.'));
      if (!result.response) throw new Error(t('artifact.error.artifactRead', 'This artifact could not be read.'));
      return result.response;
    },
    signal,
  );
}

/** Moves one session artifact into a space, Personal unless named. A name clash is refused (409) and nothing changes. */
export async function moveArtifactToSpace(
  sessionId: string,
  path: string,
  space?: string,
): Promise<ArtifactMoveResult> {
  const result = await api.session(sessionId).move({ body: { path, ...(space === undefined ? {} : { space }) } });
  if (!result.ok) throw artifactReadError(result, t('artifact.error.artifactMove', 'The artifact could not be moved.'));
  const parsed = parseArtifactMoveResult(result.data);
  if (!parsed) throw new Error(t('artifact.error.artifactMove', 'The artifact could not be moved.'));
  return parsed;
}

export async function fetchArtifactActions(sessionId: string, signal: AbortSignal): Promise<ArtifactActions> {
  try {
    const result = await api.session(sessionId).actions({ signal });
    if (!result.ok) return { reveal: false, share: false };
    return parseArtifactActions(result.data);
  } catch {
    return { reveal: false, share: false };
  }
}

export async function shareArtifact(
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<ArtifactShareResult> {
  const result = await api.session(sessionId).share({ body: { path }, ...(signal ? { signal } : {}) });
  if (!result.ok)
    throw artifactReadError(result, t('artifact.error.artifactShare', 'Could not create a temporary link.'));
  const data = parseArtifactShareResult(result.data);
  if (!data) throw new Error(t('artifact.error.invalidShare', 'The session returned an invalid share link.'));
  return data;
}
