import { HYPERFRAMES_SUFFIX } from '../../../../../../types/videoEditor';

const COMPOSITION_RE = /\.hyperframes\.html$/iu;
const ARTIFACT_RENDER_RE = /^videos\/.+\/renders\/[^/]+\.mp4$/iu;

/** Compositions anywhere in the session's artifact folder, and MP4s under `videos/<project>/renders/`. */
export function isVideoArtifactPath(path: string): boolean {
  return COMPOSITION_RE.test(path) || ARTIFACT_RENDER_RE.test(path);
}

/** Filters workspace file search results to actual `.hyperframes.html` files (excluding directories and near-suffixes). */
export function isRepositoryCompositionPath(path: string): boolean {
  const trimmed = path.trim();
  if (trimmed === '' || trimmed.endsWith('/')) return false;
  return trimmed.toLowerCase().endsWith(HYPERFRAMES_SUFFIX);
}

export interface VideoProjectItem {
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
}

export interface VideoProjectGroup<T extends VideoProjectItem = VideoProjectItem> {
  folder: string;
  title: string;
  compositions: T[];
  renders: T[];
  needsRepair: boolean;
}

export function compositionDisplayName(name: string): string {
  return name.replace(COMPOSITION_RE, '');
}

export function renderDisplayName(name: string): string {
  return name.replace(/\.mp4$/iu, '');
}

/** Groups session-artifact video compositions and their renders by project folder. */
export function groupSessionVideoItems<T extends VideoProjectItem>(items: readonly T[]): VideoProjectGroup<T>[] {
  const byFolder = new Map<string, VideoProjectGroup<T>>();

  const folderFor = (itemPath: string, isRender: boolean): string => {
    if (isRender) {
      const idx = itemPath.toLowerCase().lastIndexOf('/renders/');
      return idx > 0 ? itemPath.slice(0, idx) : '';
    }
    const slash = itemPath.lastIndexOf('/');
    return slash > 0 ? itemPath.slice(0, slash) : '';
  };

  for (const item of items) {
    const isComp = COMPOSITION_RE.test(item.path);
    const isRender = !isComp && ARTIFACT_RENDER_RE.test(item.path);
    if (!isComp && !isRender) continue;
    const folder = folderFor(item.path, isRender);
    const existing = byFolder.get(folder) ?? {
      folder,
      title: folder === '' ? 'Root' : (folder.split('/').at(-1) ?? folder),
      compositions: [],
      renders: [],
      needsRepair: folder === '',
    };
    if (isComp) existing.compositions.push(item);
    else existing.renders.push(item);
    byFolder.set(folder, existing);
  }

  return [...byFolder.values()].map((group) => ({
    ...group,
    renders: [...group.renders].sort((a, b) => b.modifiedAt - a.modifiedAt || a.name.localeCompare(b.name)),
  }));
}
