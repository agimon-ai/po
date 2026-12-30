import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { useLayoutEffect, useState } from 'react';

import type { FileItem, FileSort, FileSortDirection, FileStatus } from '../lib/files';
import {
  DEFAULT_FILE_BROWSER_FILTERS,
  FileBrowser,
  type FileBrowserFilters,
  type FileBrowserLayout,
} from './FileBrowser';

const LOCATIONS = [
  { value: 'artifacts', label: 'Artifacts' },
  { value: 'temporary', label: 'Temporary files' },
];
const DEFAULT_FILTERS: FileBrowserFilters = { ...DEFAULT_FILE_BROWSER_FILTERS, location: 'artifacts' };
interface SeenRecord {
  baseline: number;
  seen: Readonly<Record<string, number>>;
}
/** The owner's seen record, as a session's Artifacts face keeps it. */
function statusOf(item: FileItem, record: SeenRecord): FileStatus {
  const seen = record.seen[item.path];
  if (seen !== undefined) return item.modifiedAt > seen ? 'edited' : 'viewed';
  return item.modifiedAt > record.baseline ? 'new' : 'viewed';
}

const NOW = Date.UTC(2026, 9, 22, 9, 0);
const MINUTE = 60000;
const DAY = 86400000;
const ITEMS: FileItem[] = [
  { path: 'generated-images/hero-a1b2.png', name: 'hero-a1b2.png', size: 182000, modifiedAt: NOW - 2 * MINUTE },
  { path: 'generated-images/hero-c3d4.png', name: 'hero-c3d4.png', size: 176000, modifiedAt: NOW - 3 * MINUTE },
  { path: 'generated-images/logo-e5f6.png', name: 'logo-e5f6.png', size: 64000, modifiedAt: NOW - 5 * MINUTE },
  { path: 'document-automation-plan/plan.md', name: 'plan.md', size: 9200, modifiedAt: NOW - 12 * MINUTE },
  {
    path: 'document-automation-plan/contracts/openapi.v1.yaml',
    name: 'openapi.v1.yaml',
    size: 22100,
    modifiedAt: NOW - 3 * 60 * MINUTE,
  },
  {
    path: 'presentations/file-ops-architecture/index.html',
    name: 'index.html',
    size: 48000,
    modifiedAt: NOW - 50 * MINUTE,
  },
  {
    path: 'presentations/file-ops-architecture/file-ops-architecture.pdf',
    name: 'file-ops-architecture.pdf',
    size: 912000,
    modifiedAt: NOW - 55 * MINUTE,
  },
  {
    path: 'style-system-renders/42f86560.png',
    name: '42f86560.png',
    size: 88000,
    modifiedAt: NOW - 8 * MINUTE,
  },
  { path: 'plans/session-changes-inbox.md', name: 'session-changes-inbox.md', size: 14000, modifiedAt: NOW - DAY },
  { path: 'notes.md', name: 'notes.md', size: 1200, modifiedAt: NOW - 2 * DAY },
];
/** This browser first saw the session 40 minutes ago; the person opened two files since. */
const SEEN: SeenRecord = {
  baseline: NOW - 40 * MINUTE,
  seen: { 'document-automation-plan/plan.md': NOW - 30 * MINUTE, 'notes.md': NOW - 2 * DAY },
};
/** Stand-in image content drawn from theme tints, so the grid reads as pictures without real files. */
const THUMBNAILS: Record<string, string> = {
  'generated-images/hero-a1b2.png': 'bg-po-tint-green',
  'generated-images/hero-c3d4.png': 'bg-po-tint-violet',
  'generated-images/logo-e5f6.png': 'bg-po-tint-yellow',
  'style-system-renders/42f86560.png': 'bg-po-tint-blue',
};

function RailStory({
  items = ITEMS,
  initialLayout = 'tree',
  initialFilters = DEFAULT_FILTERS,
  initialQuery = '',
  openPath,
  loading,
  error,
  dark = false,
  tracked = true,
  defaultMenuOpen,
}: {
  items?: FileItem[];
  initialLayout?: FileBrowserLayout;
  initialFilters?: FileBrowserFilters;
  initialQuery?: string;
  openPath?: string;
  loading?: boolean;
  error?: string;
  dark?: boolean;
  tracked?: boolean;
  defaultMenuOpen?: 'filter' | 'sort';
}) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  const [layout, setLayout] = useState(initialLayout);
  const [query, setQuery] = useState(initialQuery);
  const [searchOpen, setSearchOpen] = useState(initialQuery !== '');
  const [filters, setFilters] = useState(initialFilters);
  const [sort, setSort] = useState<FileSort>('modified');
  const [direction, setDirection] = useState<FileSortDirection>('desc');
  const [expanded, setExpanded] = useState(
    () =>
      new Set([
        'generated-images',
        'document-automation-plan',
        'style-system-renders',
        // The opened file's folders start open, as an owner expands them on open.
        ...(openPath ?? '')
          .split('/')
          .slice(0, -1)
          .map((_, index, segments) => segments.slice(0, index + 1).join('/')),
      ]),
  );
  const [seen, setSeen] = useState(SEEN);
  const [opened, setOpened] = useState(openPath);
  return (
    <div className="flex h-[720px] w-[360px] min-h-0 flex-col border-l border-po-border-soft">
      <FileBrowser
        label="Artifacts"
        emptyDescription="Files Po makes in this session show up here."
        locations={LOCATIONS}
        items={items}
        loading={loading}
        error={error}
        onRetry={() => undefined}
        now={NOW}
        statusOf={tracked ? (item) => statusOf(item, seen) : undefined}
        layout={layout}
        onLayoutChange={setLayout}
        query={query}
        onQueryChange={setQuery}
        searchOpen={searchOpen}
        onSearchOpenChange={setSearchOpen}
        filters={filters}
        onFiltersChange={setFilters}
        sort={sort}
        direction={direction}
        onSortChange={(nextSort, nextDirection) => {
          setSort(nextSort);
          setDirection(nextDirection);
        }}
        expanded={expanded}
        onToggleFolder={(path) =>
          setExpanded((current) => {
            const next = new Set(current);
            if (next.has(path)) next.delete(path);
            else next.add(path);
            return next;
          })
        }
        openPath={opened}
        onOpen={(item) => {
          setOpened(item.path);
          setSeen((current) => ({ ...current, seen: { ...current.seen, [item.path]: item.modifiedAt } }));
        }}
        onMarkAllViewed={() =>
          setSeen((current) => ({
            ...current,
            seen: Object.fromEntries(items.map((item) => [item.path, item.modifiedAt])),
          }))
        }
        renderThumbnail={(item) =>
          THUMBNAILS[item.path] ? <span aria-hidden className={`h-full w-full ${THUMBNAILS[item.path]}`} /> : undefined
        }
        defaultMenuOpen={defaultMenuOpen}
      />
    </div>
  );
}

const meta = { title: 'Artifacts/RailFace', tags: ['style-system', 'mockup', 'web'] };
export default meta;

export const Playground = { render: () => <RailStory /> };
/** The batch Po just made, opened on the plan the person is reading. */
export const Tree = { render: () => <RailStory openPath="presentations/file-ops-architecture/index.html" /> };
/** One click on "6 new" lists everything Po made since the person last looked, with no cap. */
export const NewOnly = {
  render: () => <RailStory initialFilters={{ ...DEFAULT_FILTERS, status: 'new' }} />,
};
export const Preview = { render: () => <RailStory initialLayout="grid" /> };
export const Search = { render: () => <RailStory initialQuery="plan" /> };
export const FilterMenu = { render: () => <RailStory defaultMenuOpen="filter" /> };
export const SortMenu = { render: () => <RailStory defaultMenuOpen="sort" /> };
/** Temporary files are not tracked, so they carry no markers. */
export const Temporary = {
  render: () => <RailStory tracked={false} initialFilters={{ ...DEFAULT_FILTERS, location: 'temporary' }} />,
};
export const Loading = { render: () => <RailStory items={[]} loading /> };
export const Empty = { render: () => <RailStory items={[]} /> };
export const FilteredEmpty = { render: () => <RailStory initialQuery="missing-file" /> };
export const Error = {
  render: () => <RailStory items={ITEMS} error="Po could not load files. The last list is still shown." />,
};
export const DarkTree = { render: () => <RailStory dark openPath="presentations/file-ops-architecture/index.html" /> };
export const DarkPreview = { render: () => <RailStory dark initialLayout="grid" /> };

/** A selected file below the initial viewport is revealed when the face mounts. */
export const SelectedFile = {
  render: () => (
    <RailStory
      dark
      initialLayout="grid"
      openPath="file-60.md"
      items={Array.from({ length: 80 }, (_, index) => ({
        path: `file-${index}.md`,
        name: `file-${index}.md`,
        size: 1,
        modifiedAt: NOW - index * MINUTE,
      }))}
    />
  ),
};
