import type { SlotDeclaration, TransientTab } from '@agimon-ai/po-core/web';

import type { StyleSystemCatalogComponent, StyleSystemCatalogView } from '../../../../../types/styleSystemCatalog';

export interface BrowserSelection {
  subsystemId?: string;
  query?: string;
  /** A story directory prefix; '' browses every folder. */
  folder: string;
  tags: string[];
  storyPath: string;
  appPath: string;
  storyExport: string;
  /** A shipped Po theme name; '' keeps the project default. Kept across export and project changes. */
  theme: string;
}

export interface StoryFolder {
  path: string;
  /** The folder's own segments, compacted with any single-child chain below it. */
  label: string;
  depth: number;
  count: number;
}

const selections = new Map<string, BrowserSelection>();
export const maxFolderDepth = 5;
/** Monorepo group, category and package stay separate rows; deeper single-child chains such as src/extensions/... collapse. */
const uncompactedFolderDepth = 3;
export function initialBrowserSelection(): BrowserSelection {
  return { folder: '', tags: [], storyPath: '', appPath: '', storyExport: '', theme: '' };
}
export function browserSelection(sessionId: string | null): BrowserSelection {
  return sessionId === null ? initialBrowserSelection() : (selections.get(sessionId) ?? initialBrowserSelection());
}
export function rememberBrowserSelection(sessionId: string | null, selection: BrowserSelection): void {
  if (sessionId !== null) selections.set(sessionId, selection);
}
export function forgetBrowserSelection(sessionId: string): void {
  selections.delete(sessionId);
}
export function matchesQuery(text: string, query: string): boolean {
  const haystack = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/u)
    .filter(Boolean)
    .every((term) => haystack.includes(term));
}
export function componentKeywords(component: StyleSystemCatalogComponent): string {
  return [
    component.title,
    component.storyPath,
    ...component.tags,
    ...component.exports.map((entry) => `${entry.exportName} ${entry.label ?? ''}`),
  ].join(' ');
}

/** Paths include the owner directory. Rendering projects can differ between platforms. */
export function pickerIndex(components: readonly StyleSystemCatalogComponent[], other: string) {
  const groups = new Map<string, StyleSystemCatalogComponent[]>();
  for (const entry of components) {
    const key =
      entry.subsystem && entry.componentStem && entry.platform
        ? JSON.stringify([entry.subsystem.id, entry.componentStem])
        : entry.storyPath;
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  const scopes = new Map<string, { id: string; label: string; count: number }>();
  const rows = [...groups.values()].flatMap((group) => {
    const web = group.find((entry) => entry.platform === 'web');
    const native = group.find((entry) => entry.platform === 'native');
    // Ambiguous stems stay separate rather than dropping a story or guessing a pair.
    const variants = group.length === 2 && web && native ? [[web, native]] : group.map((entry) => [entry]);
    return variants.map((stories) => {
      const primary = stories[0]!;
      const id = primary.subsystem?.id ?? 'unassigned:' + (primary.projectPath ?? '');
      const label = primary.subsystem?.label ?? primary.projectPath ?? other;
      const scope = scopes.get(id) ?? { id, label, count: 0 };
      scope.count++;
      scopes.set(id, scope);
      const name = primary.title.split('/').at(-1) || primary.title;
      return { primary, stories, name, scope, keywords: [label, ...stories.map(componentKeywords)].join(' ') };
    });
  });
  return { rows, scopes: [...scopes.values()].sort((a, b) => a.label.localeCompare(b.label)) };
}

export function pickerResults(index: ReturnType<typeof pickerIndex>, selection: BrowserSelection) {
  return index.rows.filter(
    (row) =>
      (!selection.subsystemId || row.scope.id === selection.subsystemId) &&
      matchesQuery(row.keywords, selection.query ?? ''),
  );
}
const thumbnailConcurrency = 2;
/** One queue per picker. Each visible row owns its cancellation, including while queued. */
export function thumbnailQueue() {
  let active = 0;
  const waiting = new Set<() => void>();
  function drain() {
    for (const start of waiting) {
      if (active >= thumbnailConcurrency) break;
      waiting.delete(start);
      start();
    }
  }
  return (load: (signal: AbortSignal) => Promise<void>, unavailable: () => void) => {
    const controller = new AbortController();
    const start = () => {
      active++;
      void (async () => {
        try {
          await load(controller.signal);
        } catch {
          if (!controller.signal.aborted) unavailable();
        } finally {
          active--;
          drain();
        }
      })();
    };
    waiting.add(start);
    drain();
    return () => {
      waiting.delete(start);
      controller.abort();
    };
  };
}

/** A short second line for a component: its package and story file, instead of the full workspace path. */
export function componentDetail(component: StyleSystemCatalogComponent): string {
  const segments = component.storyPath.split('/');
  const file = segments.at(-1) ?? component.storyPath;
  // `packages/<kind>/<name>/...` names its package third; a shallower path names its folder.
  const packageName = component.projectPath?.split('/').pop() ?? (segments.length > 3 ? segments[2] : segments.at(-2));
  return packageName === undefined ? file : `${packageName} · ${file}`;
}
/**
 * Components grouped by the first segment of their story title (`Approval/HomeApprovals` is in
 * `Approval`), groups in name order, catalog order within each. `label` drops the group prefix.
 */
export function componentGroups(
  components: readonly StyleSystemCatalogComponent[],
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
) {
  const groups = new Map<string, { component: StyleSystemCatalogComponent; label: string }[]>();
  for (const component of components) {
    const slash = component.title.indexOf('/');
    const group = slash > 0 ? component.title.slice(0, slash) : t('styleSystem.ui.other', 'Other');
    const label = slash > 0 ? component.title.slice(slash + 1) : component.title;
    groups.set(group, [...(groups.get(group) ?? []), { component, label }]);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([group, items]) => ({ group, items }));
}
export function filteredComponents(catalog: StyleSystemCatalogView, selection: BrowserSelection) {
  return catalog.components.filter(
    (component) =>
      (selection.folder === '' || component.storyPath.startsWith(`${selection.folder}/`)) &&
      selection.tags.every((tag) => component.tags.includes(tag)),
  );
}

interface FolderNode {
  children: Map<string, FolderNode>;
  own: number;
  count: number;
}
/** Only folders holding stories somewhere below appear, deep single-child chains collapse, and nesting stops at maxFolderDepth. */
export function storyFolders(components: readonly StyleSystemCatalogComponent[]): StoryFolder[] {
  const root: FolderNode = { children: new Map(), own: 0, count: 0 };
  for (const component of components) {
    const end = component.storyPath.lastIndexOf('/');
    if (end <= 0) continue;
    let node = root;
    for (const segment of component.storyPath.slice(0, end).split('/')) {
      let child = node.children.get(segment);
      if (child === undefined) {
        child = { children: new Map(), own: 0, count: 0 };
        node.children.set(segment, child);
      }
      child.count += 1;
      node = child;
    }
    node.own += 1;
  }
  const folders: StoryFolder[] = [];
  const onlyChild = (node: FolderNode, depth: number) =>
    depth >= uncompactedFolderDepth && node.own === 0 && node.children.size === 1 ? [...node.children][0] : undefined;
  const walk = (node: FolderNode, prefix: string, depth: number): void => {
    for (const [segment, start] of [...node.children].sort(([a], [b]) => a.localeCompare(b))) {
      let child = start;
      let label = segment;
      for (let only = onlyChild(child, depth); only !== undefined; only = onlyChild(child, depth)) {
        label = `${label}/${only[0]}`;
        child = only[1];
      }
      const path = `${prefix}${label}`;
      folders.push({ path, label, depth, count: child.count });
      if (depth + 1 < maxFolderDepth) walk(child, `${path}/`, depth + 1);
    }
  };
  walk(root, '', 0);
  return folders;
}

interface AuthorSourceAction {
  version: 1;
  createTab(input: {
    sessionId: string;
    path: string;
    preview?: { appPath: string; storyExport: string; snapshot?: boolean };
  }): TransientTab;
}
export const authorSourceActionSlot: SlotDeclaration<AuthorSourceAction> = {
  slot: 'author.open-source',
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const action = input as Partial<AuthorSourceAction>;
    return action.version === 1 && typeof action.createTab === 'function' ? (action as AuthorSourceAction) : null;
  },
};

/** Native picker order is package first, then catalog order within each package. */
export function componentSearchIndex(components: readonly StyleSystemCatalogComponent[]) {
  const packageSegments = 3;
  return components.map((component) => ({
    component,
    group: component.projectPath ?? component.storyPath.split('/').slice(0, packageSegments).join('/'),
    keywords: componentKeywords(component).toLowerCase(),
  }));
}

export function searchComponentIndex(
  index: ReturnType<typeof componentSearchIndex>,
  selection: Pick<BrowserSelection, 'folder' | 'tags'>,
  query: string,
) {
  const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = index.filter(
    ({ component }) =>
      (selection.folder === '' || component.storyPath.startsWith(`${selection.folder}/`)) &&
      selection.tags.every((tag) => component.tags.includes(tag)),
  );
  const groups = new Map<string, typeof matches>();
  for (const entry of matches) {
    const rows = groups.get(entry.group) ?? [];
    if (terms.every((term) => entry.keywords.includes(term))) rows.push(entry);
    groups.set(entry.group, rows);
  }
  return [...groups.values()].flat();
}

/** Apply the match budget before creating native groups/rows. */
export function componentMatchGroups(matches: ReturnType<typeof componentSearchIndex>, limit: number) {
  const groups = new Map<string, StyleSystemCatalogComponent[]>();
  for (const { group, component } of matches.slice(0, limit)) {
    const rows = groups.get(group) ?? [];
    rows.push(component);
    groups.set(group, rows);
  }
  return [...groups].map(([group, rows]) => ({ group, rows }));
}
