import { TEMPORARY_ARTIFACT_PREFIX } from '../../../../../constants/artifacts';

export function imagePreviewQuery(path: string) {
  return /\.(?:png|jpe?g|webp|bmp|gif|avif)$/iu.test(path) ? { preview: 'image' } : {};
}

const ARTIFACT_PREFIX = 'artifact:';
import type {
  ArtifactActions,
  ArtifactItem,
  ArtifactMoveResult,
  ArtifactPreview,
  ArtifactScope,
  ArtifactShareResult,
} from '../../../../../types/artifacts';
import { parseArtifactSnapshot, type ArtifactMoveNotice, type ArtifactView } from './artifactView';

export type {
  ArtifactActions,
  ArtifactItem,
  ArtifactMoveNotice,
  ArtifactMoveResult,
  ArtifactPreview,
  ArtifactScope,
  ArtifactShareResult,
  ArtifactView,
};
export { parseArtifactSnapshot };

export interface ArtifactSpace {
  id: string;
  label: string;
}

/** Sealed inline media preview cap shared by artifact previews and thumbnails. */
export const MAX_INLINE_MEDIA_BYTES = 5 * 1024 * 1024;

export interface ArtifactsSession extends ArtifactView {
  loaded: boolean;
}

export interface PendingArtifactMove {
  space: string;
}

/** Stable key isolating move/save flight state across scopes even when filenames match. */
export function artifactActionKey(scope: ArtifactScope, path: string): string {
  return `${scope}:${path}`;
}

function normalizeRelativeAssetPath(baseFilePath: string, relativePath: string): string | undefined {
  const clean = relativePath.split(/[?#]/u, 1)[0] ?? '';
  if (clean === '' || clean.startsWith('/')) return undefined;
  const baseSegments = baseFilePath.split('/').filter((segment) => segment.length > 0);
  if (baseSegments.length > 0) baseSegments.pop();
  const stack = [...baseSegments];
  for (const segment of clean.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) return undefined;
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.length > 0 ? stack.join('/') : undefined;
}

/** Resolves an inline Markdown image source to a scoped session artifact request target. */
export function resolveArtifactImageTarget(
  documentPath: string,
  documentScope: ArtifactScope,
  imageSource: string,
): { scope: ArtifactScope; path: string } | undefined {
  const trimmed = imageSource.trim();
  if (trimmed === '') return undefined;
  const unwrapped =
    trimmed.startsWith(`@${ARTIFACT_PREFIX}`) || trimmed.startsWith(`@${TEMPORARY_ARTIFACT_PREFIX}`)
      ? trimmed.slice(1)
      : trimmed;
  if (unwrapped.startsWith(TEMPORARY_ARTIFACT_PREFIX)) {
    const normalized = normalizeRelativeAssetPath('', unwrapped.slice(TEMPORARY_ARTIFACT_PREFIX.length));
    return normalized ? { scope: 'temporary', path: normalized } : undefined;
  }
  if (unwrapped.startsWith(ARTIFACT_PREFIX)) {
    const normalized = normalizeRelativeAssetPath('', unwrapped.slice(ARTIFACT_PREFIX.length));
    return normalized ? { scope: 'artifacts', path: normalized } : undefined;
  }
  const normalized = normalizeRelativeAssetPath(documentPath, unwrapped);
  return normalized ? { scope: documentScope, path: normalized } : undefined;
}

export function parseArtifactPreview(raw: unknown): ArtifactPreview | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.path !== 'string' ||
    typeof candidate.content !== 'string' ||
    typeof candidate.mimeType !== 'string'
  ) {
    return undefined;
  }
  return {
    path: candidate.path,
    content: candidate.content,
    mimeType: candidate.mimeType,
    ...(typeof candidate.unavailable === 'boolean' ? { unavailable: candidate.unavailable } : {}),
    ...(typeof candidate.reason === 'string' ? { reason: candidate.reason } : {}),
  };
}

export function parseArtifactActions(raw: unknown): ArtifactActions {
  if (typeof raw !== 'object' || raw === null) return { reveal: false, share: false };
  const candidate = raw as Record<string, unknown>;
  return {
    reveal: candidate.reveal === true,
    share: candidate.share === true,
  };
}

export function parseArtifactShareResult(raw: unknown): ArtifactShareResult | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.url !== 'string' ||
    typeof candidate.expiresAt !== 'number' ||
    typeof candidate.maxDownloads !== 'number'
  ) {
    return undefined;
  }
  return {
    url: candidate.url,
    expiresAt: candidate.expiresAt,
    maxDownloads: candidate.maxDownloads,
  };
}

export function parseArtifactMoveResult(raw: unknown): ArtifactMoveResult | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.path !== 'string' || typeof candidate.reference !== 'string') return undefined;
  return {
    path: candidate.path,
    reference: candidate.reference,
    ...(typeof candidate.partial === 'string' ? { partial: candidate.partial } : {}),
  };
}
