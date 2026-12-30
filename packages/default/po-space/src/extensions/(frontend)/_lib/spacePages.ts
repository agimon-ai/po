import type { SpaceFile, SpaceFolder } from '../../../types/space';

export interface SpacePageNode {
  readonly kind: 'page' | 'folder' | 'file';
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly file?: SpaceFile;
  /** Exact on-disk folder path backing subpages (for merged pages or standalone folders). */
  readonly folderPath?: string;
  readonly children: readonly SpacePageNode[];
  readonly canAddSubpage: boolean;
  /** True when a page currently has a sibling child folder; disables paired rename/move in Pages view. */
  readonly hasChildFolder: boolean;
}

const MD_EXT_RE = /\.md$/iu;
function hasInvalidSegmentChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x2f || code === 0x5c) return true;
  }
  return false;
}

export function normalizePageKey(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

export function isMarkdownPagePath(path: string): boolean {
  return MD_EXT_RE.test(path);
}

export function parentDirectoryOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

export function baseNameOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

export function pageTitleFromPath(path: string): string {
  const name = baseNameOf(path);
  return isMarkdownPagePath(name) ? name.replace(MD_EXT_RE, '') : name;
}

/** Root `workflow.md` cannot host a sibling `workflow/` folder because `workflow` is a reserved first segment. */
export function isReservedRootWorkflowPage(path: string): boolean {
  return !path.includes('/') && normalizePageKey(pageTitleFromPath(path)) === 'workflow';
}

export function isReservedRootWorkflowFolder(folderPath: string): boolean {
  return !folderPath.includes('/') && normalizePageKey(folderPath) === 'workflow';
}

export function sanitizePageTitleToPath(title: string, parentDir: string): string | undefined {
  const trimmed = title.trim().replace(MD_EXT_RE, '').trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || hasInvalidSegmentChar(trimmed)) {
    return undefined;
  }
  const filename = `${trimmed}.md`;
  return parentDir ? `${parentDir}/${filename}` : filename;
}

/**
 * Resolves the sibling folder path where subpages of `pagePath` live.
 * Matches an existing sibling folder case-insensitively (NFC) to preserve on-disk casing.
 */
export function subpageFolderForPage(pagePath: string, folders: readonly SpaceFolder[]): string {
  const parentDir = parentDirectoryOf(pagePath);
  const stem = pageTitleFromPath(pagePath);
  const target = parentDir ? `${parentDir}/${stem}` : stem;
  const targetKey = normalizePageKey(target);
  const existing = folders.find((folder) => normalizePageKey(folder.path) === targetKey);
  return existing ? existing.path : target;
}

/**
 * Computes the next unused Markdown page path in `parentDir`, avoiding collisions with BOTH
 * existing file paths and existing sibling folder names (case-insensitive NFC).
 */
export function nextUntitledPath(
  existingFilePaths: readonly string[],
  existingFolderPaths: readonly string[],
  parentDir = '',
  baseName = 'Untitled',
): string {
  const fileKeys = new Set(existingFilePaths.map(normalizePageKey));
  const folderKeys = new Set(existingFolderPaths.map(normalizePageKey));
  const prefix = parentDir ? `${parentDir}/` : '';

  for (let n = 1; n <= 100; n++) {
    const stem = n === 1 ? baseName : `${baseName} ${n}`;
    const candidateFile = `${prefix}${stem}.md`;
    const candidateFolder = `${prefix}${stem}`;
    if (!fileKeys.has(normalizePageKey(candidateFile)) && !folderKeys.has(normalizePageKey(candidateFolder))) {
      return candidateFile;
    }
  }
  return `${prefix}${baseName} ${Date.now()}.md`;
}

/** Computes a collision-free copy path beside `originalPath` for conflict/missing recovery. */
export function nextCopyPath(
  originalPath: string,
  existingFilePaths: readonly string[],
  existingFolderPaths: readonly string[],
): string {
  const parentDir = parentDirectoryOf(originalPath);
  const name = baseNameOf(originalPath);
  const isMd = isMarkdownPagePath(name);
  const stem = isMd ? name.replace(MD_EXT_RE, '') : name;
  const ext = isMd ? '.md' : '';
  const prefix = parentDir ? `${parentDir}/` : '';
  const fileKeys = new Set(existingFilePaths.map(normalizePageKey));
  const folderKeys = new Set(existingFolderPaths.map(normalizePageKey));

  for (let n = 1; n <= 100; n++) {
    const suffix = n === 1 ? ' (copy)' : ` (copy ${n})`;
    const candidateStem = `${stem}${suffix}`;
    const candidateFile = `${prefix}${candidateStem}${ext}`;
    const candidateFolder = `${prefix}${candidateStem}`;
    if (
      !fileKeys.has(normalizePageKey(candidateFile)) &&
      (!isMd || !folderKeys.has(normalizePageKey(candidateFolder)))
    ) {
      return candidateFile;
    }
  }
  return `${prefix}${stem} (copy ${Date.now()})${ext}`;
}

interface MutableDir {
  readonly path: string;
  readonly name: string;
  readonly explicitFolder?: SpaceFolder;
  readonly files: SpaceFile[];
  readonly subdirs: Map<string, MutableDir>;
}

function ensureDir(root: MutableDir, folderPath: string, explicit?: SpaceFolder): MutableDir {
  if (!folderPath) return root;
  const parts = folderPath.split('/').filter(Boolean);
  let cursor = root;
  let built = '';
  for (const part of parts) {
    built = built ? `${built}/${part}` : part;
    const key = normalizePageKey(part);
    let next = cursor.subdirs.get(key);
    if (!next) {
      next = { path: built, name: part, files: [], subdirs: new Map() };
      cursor.subdirs.set(key, next);
    }
    cursor = next;
  }
  if (explicit && !cursor.explicitFolder) {
    return Object.assign(cursor, { explicitFolder: explicit });
  }
  return cursor;
}

function buildDirNodes(dir: MutableDir): SpacePageNode[] {
  const consumedSubdirKeys = new Set<string>();
  const pageNodes: SpacePageNode[] = [];
  const fileNodes: SpacePageNode[] = [];

  for (const file of dir.files) {
    if (isMarkdownPagePath(file.path)) {
      const stem = pageTitleFromPath(file.path);
      const stemKey = normalizePageKey(stem);
      const siblingDir = dir.subdirs.get(stemKey);
      const hasChildFolder = siblingDir !== undefined;
      if (siblingDir) {
        consumedSubdirKeys.add(stemKey);
      }
      pageNodes.push({
        kind: 'page',
        id: `page:${file.path}`,
        title: stem,
        path: file.path,
        file,
        ...(siblingDir ? { folderPath: siblingDir.path } : {}),
        children: siblingDir ? buildDirNodes(siblingDir) : [],
        canAddSubpage: !isReservedRootWorkflowPage(file.path),
        hasChildFolder,
      });
    } else {
      fileNodes.push({
        kind: 'file',
        id: `file:${file.path}`,
        title: baseNameOf(file.path),
        path: file.path,
        file,
        children: [],
        canAddSubpage: false,
        hasChildFolder: false,
      });
    }
  }

  const folderNodes: SpacePageNode[] = [];
  for (const [key, subdir] of dir.subdirs) {
    if (consumedSubdirKeys.has(key)) continue;
    folderNodes.push({
      kind: 'folder',
      id: `folder:${subdir.path}`,
      title: subdir.name,
      path: subdir.path,
      folderPath: subdir.path,
      children: buildDirNodes(subdir),
      canAddSubpage: !isReservedRootWorkflowFolder(subdir.path),
      hasChildFolder: false,
    });
  }

  const byTitle = (a: SpacePageNode, b: SpacePageNode) =>
    a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' }) || a.path.localeCompare(b.path);

  return [...pageNodes, ...folderNodes].sort(byTitle).concat(fileNodes.sort(byTitle));
}

/**
 * Builds the page-first hierarchy from a Space listing's files and folders.
 * - Merges `Plan.md` + `Plan/` (case-folded NFC) into one expandable page node.
 * - Keeps `Plan/index.md` as an ordinary child page under `Plan`.
 * - Preserves empty and orphan folders so no folder is hidden.
 */
export function buildSpacePageTree(
  files: readonly SpaceFile[],
  folders: readonly SpaceFolder[],
): readonly SpacePageNode[] {
  const root: MutableDir = { path: '', name: '', files: [], subdirs: new Map() };
  for (const folder of folders) {
    ensureDir(root, folder.path, folder);
  }
  for (const file of files) {
    const parent = ensureDir(root, parentDirectoryOf(file.path));
    parent.files.push(file);
  }
  return buildDirNodes(root);
}

/** Filters a page tree by title or path, preserving ancestor nodes whenever a descendant matches. */
export function filterPageTree(nodes: readonly SpacePageNode[], query: string): readonly SpacePageNode[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return nodes;
  const result: SpacePageNode[] = [];
  for (const node of nodes) {
    const filteredChildren = filterPageTree(node.children, needle);
    const selfMatches = node.title.toLowerCase().includes(needle) || node.path.toLowerCase().includes(needle);
    if (selfMatches || filteredChildren.length > 0) {
      result.push({
        ...node,
        children: selfMatches && filteredChildren.length === 0 ? node.children : filteredChildren,
      });
    }
  }
  return result;
}

/** Flattens a page tree in visual order for keyboard navigation or phone drill-down. */
export function flattenVisiblePageNodes(
  nodes: readonly SpacePageNode[],
  expandedIds: ReadonlySet<string>,
  expandAll = false,
): readonly { node: SpacePageNode; depth: number }[] {
  const out: { node: SpacePageNode; depth: number }[] = [];
  const walk = (items: readonly SpacePageNode[], depth: number) => {
    for (const node of items) {
      out.push({ node, depth });
      if (node.children.length > 0 && (expandAll || expandedIds.has(node.id))) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return out;
}
