import { VIDEO_ARTIFACT_PREFIX, type VideoAssetKind } from '../../../../../../types/videoEditor';

const EXTENSION_KIND: Readonly<Record<string, VideoAssetKind>> = {
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  webp: 'image',
  gif: 'image',
  mp4: 'video',
  webm: 'video',
  mov: 'video',
  mp3: 'audio',
  wav: 'audio',
  m4a: 'audio',
  ogg: 'audio',
};

const VIDEOS_SOURCE_RENDER = /^videos\/.+\/renders\/[^/]+\.mp4$/iu;

/** Returns the allowed media family for a file path, or undefined for excluded formats (such as SVG or HTML). */
export function mediaKindFromPath(path: string): VideoAssetKind | undefined {
  const clean = path.startsWith(VIDEO_ARTIFACT_PREFIX) ? path.slice(VIDEO_ARTIFACT_PREFIX.length) : path;
  const slash = clean.lastIndexOf('/');
  const fileName = slash < 0 ? clean : clean.slice(slash + 1);
  if (fileName.startsWith('.')) return undefined;
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return EXTENSION_KIND[fileName.slice(dot + 1).toLowerCase()];
}

export function isAllowedMediaPath(path: string): boolean {
  return mediaKindFromPath(path) !== undefined;
}

/** Filters the full candidate list before capping, so a late match is never hidden by the cap. */
export function filterMediaCandidates<T extends { path: string; name?: string }>(
  items: readonly T[],
  query: string,
  cap = 8,
): { items: T[]; total: number; truncated: boolean } {
  const needle = query.trim().toLowerCase();
  const matched = items.filter((item) => {
    if (!isAllowedMediaPath(item.path)) return false;
    if (needle === '') return true;
    const label = (item.name ?? item.path).toLowerCase();
    return label.includes(needle) || item.path.toLowerCase().includes(needle);
  });
  return {
    items: matched.slice(0, cap),
    total: matched.length,
    truncated: matched.length > cap,
  };
}

/**
 * True only when the render output is in session-artifact scope AND matches `^videos/.+/renders/[^/]+\.mp4$`,
 * so Artifacts > Videos actually lists a row with actions for it.
 */
export function isLargeRenderInVideosSource(path: string): boolean {
  if (!path.startsWith(VIDEO_ARTIFACT_PREFIX)) return false;
  return VIDEOS_SOURCE_RENDER.test(path.slice(VIDEO_ARTIFACT_PREFIX.length));
}

export function isCrossScopeImport(source: string, compositionPath: string): boolean {
  return source.startsWith(VIDEO_ARTIFACT_PREFIX) && !compositionPath.startsWith(VIDEO_ARTIFACT_PREFIX);
}
