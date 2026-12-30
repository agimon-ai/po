import { currentLocale, t } from '@agimon-ai/po-core/web';

/** One listed file, its path relative to the folder being browsed. */
export interface FileItem {
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
}

export type FileLayout = 'tree' | 'list' | 'grid';
export type FileKind = 'Markdown' | 'Image' | 'Code' | 'Web page' | 'Data' | 'Document' | 'Other';
export type FileModified = 'any' | 'today' | '7days' | '30days';
export type FileSort = 'name' | 'size' | 'modified';
export type FileSortDirection = 'asc' | 'desc';
/** What the person has seen: New (never opened), Edited (changed since opened), or Viewed. */
export type FileStatus = 'new' | 'edited' | 'viewed';
export type FileStatusFilter = 'all' | FileStatus;

export interface FileFilters {
  query?: string;
  type?: FileKind | 'any';
  modified?: FileModified;
}

export function isFileLayout(value: unknown): value is FileLayout {
  return value === 'tree' || value === 'list' || value === 'grid';
}

export function fileKind(path: string): FileKind {
  if (/\.(?:md|markdown)$/iu.test(path)) return 'Markdown';
  if (/\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico|tiff?)$/iu.test(path)) return 'Image';
  if (/\.html?$/iu.test(path)) return 'Web page';
  if (/\.(?:jsonl?|csv|tsv|ya?ml|xml|toml|parquet|sqlite|db)$/iu.test(path)) return 'Data';
  if (
    /\.(?:[cm]?[jt]sx?|css|scss|sass|less|py|sh|bash|go|rs|rb|java|c|cpp|cc|h|hpp|sql|swift|kt|kts|php|vue|svelte)$/iu.test(
      path,
    )
  )
    return 'Code';
  if (/\.(?:pdf|txt|rtf|docx?|xlsx?|pptx?|odt|ods|odp)$/iu.test(path)) return 'Document';
  return 'Other';
}

/** Time is supplied by the caller. Today starts at local midnight; day windows are inclusive. */
export function filterFiles<T extends FileItem>(items: readonly T[], filters: FileFilters, now: number): T[] {
  const query = (filters.query ?? '').trim().toLowerCase();
  const modified = filters.modified ?? 'any';
  const day = 24 * 60 * 60 * 1000;
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const since = modified === 'today' ? midnight.getTime() : now - (modified === '7days' ? 7 : 30) * day;
  return items.filter(
    (item) =>
      item.path.toLowerCase().includes(query) &&
      (!filters.type || filters.type === 'any' || fileKind(item.path) === filters.type) &&
      (modified === 'any' || (item.modifiedAt >= since && item.modifiedAt <= now)),
  );
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Sort a copy, with an ascending full-path tie breaker in either direction. */
export function sortFiles<T extends FileItem>(items: readonly T[], sort: FileSort, direction: FileSortDirection): T[] {
  return [...items].sort((left, right) => {
    const order =
      sort === 'name'
        ? comparePaths(left.name.toLowerCase(), right.name.toLowerCase())
        : sort === 'size'
          ? left.size - right.size
          : left.modifiedAt - right.modifiedAt;
    return order * (direction === 'asc' ? 1 : -1) || comparePaths(left.path, right.path);
  });
}

/** Newest first, path as the tie breaker. */
export function newestFiles<T extends FileItem>(items: readonly T[]): T[] {
  return [...items].sort((left, right) => right.modifiedAt - left.modifiedAt || comparePaths(left.path, right.path));
}

interface FileDirectory<T> {
  path: string;
  dirs: Map<string, FileDirectory<T>>;
  files: T[];
  count: number;
}

export type FileTreeRow<T extends FileItem = FileItem> =
  | { kind: 'dir'; path: string; name: string; depth: number; open: boolean; count: number }
  | { kind: 'file'; item: T; depth: number };

/** Derive folders from already filtered, sorted files. Folders precede files and compact single-child chains. */
export function fileTree<T extends FileItem>(items: readonly T[], isOpen: (path: string) => boolean): FileTreeRow<T>[] {
  const root: FileDirectory<T> = { path: '', dirs: new Map(), files: [], count: 0 };
  for (const item of items) {
    let dir = root;
    dir.count++;
    for (const segment of item.path.split('/').slice(0, -1)) {
      let next = dir.dirs.get(segment);
      if (!next) {
        next = { path: dir.path ? `${dir.path}/${segment}` : segment, dirs: new Map(), files: [], count: 0 };
        dir.dirs.set(segment, next);
      }
      dir = next;
      dir.count++;
    }
    dir.files.push(item);
  }
  const rows: FileTreeRow<T>[] = [];
  const walk = (dir: FileDirectory<T>, depth: number): void => {
    for (const [segment, child] of [...dir.dirs].sort(([left], [right]) => comparePaths(left, right))) {
      let name = segment;
      let node = child;
      while (node.files.length === 0 && node.dirs.size === 1) {
        const [[nextName, next]] = [...node.dirs] as [[string, FileDirectory<T>]];
        name = `${name}/${nextName}`;
        node = next;
      }
      const open = isOpen(node.path);
      rows.push({ kind: 'dir', path: node.path, name, depth, open, count: node.count });
      if (open) walk(node, depth + 1);
    }
    for (const item of dir.files) rows.push({ kind: 'file', item, depth });
  };
  walk(root, 0);
  return rows;
}

/** `Modified today` on the same calendar day, otherwise the short date. */
export function modifiedLabel(modifiedAt: number, now: number): string {
  const date = new Date(modifiedAt);
  return date.toDateString() === new Date(now).toDateString()
    ? t('webComponents.files.modifiedToday', 'Modified today')
    : t('webComponents.files.modifiedOn', 'Modified {date}', {
        date: date.toLocaleDateString(currentLocale(), { month: 'short', day: 'numeric' }),
      });
}

/** Compact age for a narrow row: `now`, `5m`, `3h`, `2d`, then the short date. */
export function ageLabel(modifiedAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - modifiedAt) / 60000);
  if (minutes < 1) return t('webComponents.files.ageNow', 'now');
  if (minutes < 60) return t('webComponents.files.ageMinutes', '{count}m', { count: minutes });
  if (minutes < 60 * 24) return t('webComponents.files.ageHours', '{count}h', { count: Math.floor(minutes / 60) });
  if (minutes < 60 * 24 * 7)
    return t('webComponents.files.ageDays', '{count}d', { count: Math.floor(minutes / (60 * 24)) });
  return new Date(modifiedAt).toLocaleDateString(currentLocale(), { month: 'short', day: 'numeric' });
}

export function sizeLabel(size: number): string {
  return size < 1024
    ? `${size} B`
    : size < 1024 * 1024
      ? `${Math.ceil(size / 1024)} KB`
      : `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/** Resolves document assets within the browsed folder, never into another filesystem root. */
export function fileAssetPath(documentPath: string, imagePath: string): string {
  if (!imagePath || imagePath.startsWith('/') || imagePath.includes('\\') || /^[a-z][a-z0-9+.-]*:/iu.test(imagePath))
    throw new Error(t('webComponents.files.imageRelative', 'Images must use a relative path.'));
  const segments = documentPath.split('/').slice(0, -1);
  for (const segment of imagePath.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0)
        throw new Error(t('webComponents.files.imageOutside', 'The image is outside this folder.'));
      segments.pop();
    } else segments.push(segment);
  }
  if (segments.length === 0) throw new Error(t('webComponents.files.imageEmpty', 'The image path is empty.'));
  return segments.join('/');
}

export function filePreviewMode(path: string): 'markdown' | 'html' | 'media' | 'code' | 'text' {
  if (/\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico|mp3|wav|m4a|ogg|m4v|mp4|mov|webm|pdf)$/iu.test(path)) return 'media';
  if (/\.(?:md|markdown)$/iu.test(path)) return 'markdown';
  if (/\.html?$/iu.test(path)) return 'html';
  if (/\.(?:[cm]?[jt]sx?|json|ya?ml|css|scss|py|sh|bash|go|rs|rb|java|c|cpp|h|sql|xml|toml)$/iu.test(path))
    return 'code';
  return 'text';
}

/** Bounded text a file preview shows; `unavailable` explains why there is no text. */
export interface FileTextPreview {
  path: string;
  content: string;
  mimeType: string;
  unavailable?: boolean;
  reason?: string;
}
