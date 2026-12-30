import { COMPACTION_ARTIFACT_DIRECTORY, TEMPORARY_ARTIFACT_PREFIX } from '../../../../../constants/artifacts';
import type { ArtifactItem } from '../../../../../types/artifacts';

export type ArtifactSourceFileItem = ArtifactItem;

/** True when a path belongs to the session temporary folder (`temporary:<rel>`). */
export function isTemporaryArtifactPath(path: string): boolean {
  return path.startsWith(TEMPORARY_ARTIFACT_PREFIX);
}

/** Temporary files are agent scratch: they never enter Recent or unseen freshness counts. */
export function isTrackedSessionArtifact(item: Pick<ArtifactSourceFileItem, 'path'>): boolean {
  return !isTemporaryArtifactPath(item.path);
}

/** Keep compaction history browsable in its section without surfacing it in Recent. */
export function isRecentArtifact(item: Pick<ArtifactSourceFileItem, 'path'>): boolean {
  return isTrackedSessionArtifact(item) && !item.path.startsWith(`${COMPACTION_ARTIFACT_DIRECTORY}/`);
}
/** Count of claimed session artifacts (excluding temporary scratch) for category menus and triggers. */
export function countTrackedSessionItems(items: readonly Pick<ArtifactSourceFileItem, 'path'>[]): number {
  return items.filter(isTrackedSessionArtifact).length;
}

/** Resolves a saved row anchor key to its current index, falling back to 0 when the row disappeared. */
export function resolveScrollAnchorIndex(rowKeys: readonly string[], anchor: string | undefined): number {
  if (anchor === undefined) return 0;
  const index = rowKeys.indexOf(anchor);
  return index >= 0 ? index : 0;
}

/** A section a plugin fill or the host owns, keyed `<pluginId>:<fillId>`. */
export interface ArtifactSourceKey {
  key: string;
  folders: readonly string[];
  match?: (path: string) => boolean;
  omit?: (item: ArtifactSourceFileItem) => boolean;
  temporary?: true;
}

/** The files each source claims by top-level folder, then by `match`, in source order; the rest are Other. */
export function groupArtifactSources<Source extends ArtifactSourceKey, Item extends ArtifactSourceFileItem>(
  items: readonly Item[],
  sources: readonly Source[],
): { sections: { source: Source; items: Item[] }[]; other: Item[] } {
  // ponytail: a folder two plugins claim goes to the first fill by order, like other slot collisions; no diagnostic yet.
  const owner = new Map<string, number>();
  sources.forEach((source, index) => {
    for (const folder of source.folders) if (!owner.has(folder)) owner.set(folder, index);
  });
  const sections = sources.map((source) => ({ source, items: [] as Item[] }));
  const other: Item[] = [];
  for (const item of items) {
    const slash = item.path.indexOf('/');
    const folderOwner = slash > 0 ? owner.get(item.path.slice(0, slash)) : undefined;
    const index = folderOwner ?? sources.findIndex((source) => source.match?.(item.path) === true);
    if (index === -1) other.push(item);
    else if (sources[index]!.omit?.(item) !== true) sections[index]!.items.push(item);
  }
  return { sections, other };
}

/**
 * Session temporary files per source, claimed only by sources that opt in with `temporary`, by `match`, first wins.
 * Paths gain `temporary:` so they never collide with an artifact of the same path. Unclaimed ones are not listed.
 */
export function claimTemporaryArtifacts<Item extends ArtifactSourceFileItem>(
  items: readonly Item[],
  sources: readonly ArtifactSourceKey[],
): Item[][] {
  const claimed = sources.map(() => [] as Item[]);
  for (const item of items) {
    const index = sources.findIndex((source) => source.temporary === true && source.match?.(item.path) === true);
    if (index !== -1) claimed[index]!.push({ ...item, path: `${TEMPORARY_ARTIFACT_PREFIX}${item.path}` });
  }
  return claimed;
}

/** Case-insensitive match on the path, which carries the folder, the name and its extension. */
export function matchesArtifactQuery(item: Pick<ArtifactSourceFileItem, 'path'>, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return needle === '' || item.path.toLowerCase().includes(needle);
}

/** Which section opens: the remembered one while it still exists, else Recent (`null`), so first use shows the newest files. */
export function initialArtifactSource(remembered: string | null | undefined, keys: readonly string[]): string | null {
  return remembered && keys.includes(remembered) ? remembered : null;
}
