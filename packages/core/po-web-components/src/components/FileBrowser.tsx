import { useT } from '@agimon-ai/po-core/web';
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  GridIcon,
  ImageIcon,
  SearchIcon,
  SlidersIcon,
} from '../icons/icons';
import {
  ageLabel,
  fileKind,
  fileTree,
  filterFiles,
  sortFiles,
  type FileItem,
  type FileKind,
  type FileModified,
  type FileSort,
  type FileSortDirection,
  type FileStatus,
  type FileStatusFilter,
} from '../lib/files';
import { Badge } from './Badge';
import { Button } from './Button';
import { Dot } from './Dot';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from './DropdownMenu';
import { EmptyState } from './EmptyState';
import { Input } from './Input';
import { tabVariants } from './Tabs';

/** The browser has no List layout; a stored `list` (shared with native) reads as Tree. */
export type FileBrowserLayout = 'tree' | 'grid';

export interface FileBrowserFilters {
  status: FileStatusFilter;
  type: FileKind | 'any';
  modified: FileModified;
  /** One of `locations`; ignored when there are none. */
  location: string;
}

export const DEFAULT_FILE_BROWSER_FILTERS: FileBrowserFilters = {
  status: 'all',
  type: 'any',
  modified: 'any',
  location: '',
};

export interface FileBrowserProps {
  items: readonly FileItem[];
  /** Names the region and its search, such as "Artifacts" or "Personal". */
  label: string;
  /** Folders the person can switch between, first one the default. Two or more show a Location filter. */
  locations?: readonly { value: string; label: string }[];
  /** What appears here, for the empty state. Without it the browser shows no empty state of its own. */
  emptyDescription?: string;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  /** Caller-supplied initial clock, so ages and Modified windows render deterministically. */
  now: number;
  /** New, Edited or Viewed per file. Absent where seen state is not tracked. */
  statusOf?: (item: FileItem) => FileStatus;
  layout: FileBrowserLayout;
  onLayoutChange: (layout: FileBrowserLayout) => void;
  query: string;
  onQueryChange: (query: string) => void;
  /** Without these the browser shows no search of its own; a host with one search box leaves them out. */
  searchOpen?: boolean;
  onSearchOpenChange?: (open: boolean) => void;
  filters: FileBrowserFilters;
  onFiltersChange: (filters: FileBrowserFilters) => void;
  sort: FileSort;
  direction: FileSortDirection;
  onSortChange: (sort: FileSort, direction: FileSortDirection) => void;
  expanded: ReadonlySet<string>;
  onToggleFolder: (path: string) => void;
  /** The file showing in the main area, highlighted so the person keeps their place. */
  openPath?: string;
  onOpen: (item: FileItem) => void;
  onMarkAllViewed?: () => void;
  renderRowActions?: (item: FileItem) => ReactNode;
  renderThumbnail?: (item: FileItem) => ReactNode;
  /** Drag data for a file, keyed by data type; a file row is draggable only when this returns data. */
  itemDrag?: (item: FileItem) => Record<string, string> | undefined;
  /** Story and test seam: render one menu already open. */
  defaultMenuOpen?: 'filter' | 'sort';
}

const STATUS_OPTIONS: readonly FileStatusFilter[] = ['all', 'new', 'edited', 'viewed'];
const TYPE_OPTIONS: readonly (FileKind | 'any')[] = [
  'any',
  'Markdown',
  'Image',
  'Code',
  'Web page',
  'Data',
  'Document',
  'Other',
];
const MODIFIED_OPTIONS: readonly FileModified[] = ['any', 'today', '7days', '30days'];
const SORT_OPTIONS = ['modified:desc', 'modified:asc', 'name:asc', 'name:desc', 'size:desc', 'size:asc'] as const;
type SortKey = (typeof SORT_OPTIONS)[number];
type Translate = ReturnType<typeof useT>;

function statusLabels(t: Translate): Record<FileStatusFilter, string> {
  return {
    all: t('webComponents.fileBrowser.statusAll', 'All'),
    new: t('webComponents.fileBrowser.statusNew', 'New'),
    edited: t('webComponents.fileBrowser.statusEdited', 'Edited'),
    viewed: t('webComponents.fileBrowser.statusViewed', 'Viewed'),
  };
}

function typeLabels(t: Translate): Record<FileKind | 'any', string> {
  return {
    any: t('webComponents.fileBrowser.typeAll', 'All types'),
    Markdown: t('webComponents.fileBrowser.typeMarkdown', 'Markdown'),
    Image: t('webComponents.fileBrowser.typeImage', 'Image'),
    Code: t('webComponents.fileBrowser.typeCode', 'Code'),
    'Web page': t('webComponents.fileBrowser.typeWebPage', 'Web page'),
    Data: t('webComponents.fileBrowser.typeData', 'Data'),
    Document: t('webComponents.fileBrowser.typeDocument', 'Document'),
    Other: t('webComponents.fileBrowser.typeOther', 'Other'),
  };
}

function modifiedLabels(t: Translate): Record<FileModified, string> {
  return {
    any: t('webComponents.fileBrowser.modifiedAny', 'Any time'),
    today: t('webComponents.fileBrowser.modifiedToday', 'Today'),
    '7days': t('webComponents.fileBrowser.modified7days', 'Past 7 days'),
    '30days': t('webComponents.fileBrowser.modified30days', 'Past 30 days'),
  };
}

function sortLabels(t: Translate): Record<SortKey, string> {
  return {
    'modified:desc': t('webComponents.fileBrowser.sortRecent', 'Recently changed'),
    'modified:asc': t('webComponents.fileBrowser.sortOldest', 'Oldest first'),
    'name:asc': t('webComponents.fileBrowser.sortNameAsc', 'Name A to Z'),
    'name:desc': t('webComponents.fileBrowser.sortNameDesc', 'Name Z to A'),
    'size:desc': t('webComponents.fileBrowser.sortLargest', 'Largest first'),
    'size:asc': t('webComponents.fileBrowser.sortSmallest', 'Smallest first'),
  };
}

function StatusMark({ status }: { status: FileStatus | undefined }) {
  const t = useT();
  if (status === 'new')
    return (
      <Badge tone="green" size="xs" className="shrink-0 bg-po-tint-green">
        {t('webComponents.fileBrowser.statusNew', 'New')}
      </Badge>
    );
  if (status === 'edited')
    return (
      <Badge tone="green" size="xs" className="shrink-0">
        {t('webComponents.fileBrowser.statusEdited', 'Edited')}
      </Badge>
    );
  return status === 'viewed' ? (
    <span className="sr-only">{t('webComponents.fileBrowser.viewedSuffix', ', viewed')}</span>
  ) : null;
}

/** A browsable folder of files: tree or preview grid, filters, sort and search, with what the person has not seen. */
export function FileBrowser(props: FileBrowserProps) {
  const {
    items,
    label,
    locations = [],
    emptyDescription,
    loading,
    error,
    onRetry,
    now,
    statusOf,
    layout,
    onLayoutChange,
    query,
    onQueryChange,
    searchOpen,
    onSearchOpenChange,
    filters,
    onFiltersChange,
    sort,
    direction,
    onSortChange,
    expanded,
    onToggleFolder,
    openPath,
    onOpen,
    onMarkAllViewed,
    renderThumbnail,
    renderRowActions,
    itemDrag,
    defaultMenuOpen,
  } = props;
  const t = useT();
  const inventory = useRef<HTMLDivElement>(null);
  const revealed = useRef<string | undefined>(undefined);
  const statuses = new Map(items.map((item) => [item.path, statusOf?.(item)]));
  const newCount = items.filter((item) => statuses.get(item.path) === 'new').length;
  const editedCount = items.filter((item) => statuses.get(item.path) === 'edited').length;
  const defaultLocation = locations[0]?.value ?? '';
  // The files a set of filters keeps; each filter option counts with the other groups as they are.
  const matching = (choice: FileBrowserFilters) =>
    filterFiles(items, { query, type: choice.type, modified: choice.modified }, now).filter(
      (item) => choice.status === 'all' || statuses.get(item.path) === choice.status,
    );
  const countWith = (change: Partial<FileBrowserFilters>) => (
    <DropdownMenuShortcut className="pl-4 tabular-nums">
      {matching({ ...filters, ...change }).length}
    </DropdownMenuShortcut>
  );
  const filtered = sortFiles(matching(filters), sort, direction);
  const filtering = query !== '' || filters.status !== 'all' || filters.type !== 'any' || filters.modified !== 'any';
  const rows =
    layout === 'tree'
      ? fileTree(filtered, (path) => filtering || expanded.has(path))
      : filtered.map((item) => ({ kind: 'file' as const, item, depth: 0 }));
  useEffect(() => {
    const selection = `${layout}:${openPath}`;
    if (loading || openPath === undefined || revealed.current === selection) return;
    const selected = inventory.current?.querySelector<HTMLElement>('[aria-current="true"]');
    if (selected === null || selected === undefined) return;
    selected.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    revealed.current = selection;
  }, [layout, loading, openPath, rows]);
  const unviewedUnder = (folder: string) =>
    filtered.filter((item) => item.path.startsWith(`${folder}/`) && statuses.get(item.path) !== 'viewed' && statusOf)
      .length;
  const sortValue = `${sort}:${direction}` as SortKey;
  const clear = () => {
    onQueryChange('');
    onFiltersChange({ ...DEFAULT_FILE_BROWSER_FILTERS, location: filters.location });
  };
  const toggleStatus = (status: FileStatus) =>
    onFiltersChange({ ...filters, status: filters.status === status ? 'all' : status });
  const moveFocus = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const inventory = event.currentTarget.closest('[data-testid="file-browser"]');
    const buttons = [...(inventory?.querySelectorAll<HTMLButtonElement>('[data-file-row]') ?? [])];
    const index = buttons.indexOf(event.currentTarget);
    if (index < 0) return;
    event.preventDefault();
    buttons[Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  };

  return (
    <section
      data-testid="file-browser"
      aria-label={label}
      className="flex min-h-0 flex-1 flex-col bg-po-rail text-po-text"
    >
      <div
        role="toolbar"
        aria-label={t('webComponents.fileBrowser.toolbar', '{label} view', { label })}
        className="flex shrink-0 items-center gap-1 px-3 pt-3 pb-2"
      >
        <DropdownMenu defaultOpen={defaultMenuOpen === 'filter'}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="text-po-text">
              <SlidersIcon aria-hidden className="size-3.5" />
              {t('webComponents.fileBrowser.filter', 'Filter')}
              {filters.status !== 'all' ||
              filters.type !== 'any' ||
              filters.modified !== 'any' ||
              (locations.length > 1 && filters.location !== defaultLocation) ? (
                <Dot tone="green" aria-label={t('webComponents.fileBrowser.filtersOn', 'Filters on')} />
              ) : null}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56">
            {statusOf ? (
              <>
                <DropdownMenuLabel>{t('webComponents.fileBrowser.status', 'Status')}</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={filters.status}
                  onValueChange={(status) => onFiltersChange({ ...filters, status: status as FileStatusFilter })}
                >
                  {STATUS_OPTIONS.map((status) => (
                    <DropdownMenuRadioItem key={status} value={status}>
                      {statusLabels(t)[status]}
                      {countWith({ status })}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
              </>
            ) : null}
            <DropdownMenuLabel>{t('webComponents.fileBrowser.type', 'Type')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={filters.type}
              onValueChange={(type) => onFiltersChange({ ...filters, type: type as FileKind | 'any' })}
            >
              {TYPE_OPTIONS.map((type) => (
                <DropdownMenuRadioItem key={type} value={type}>
                  {typeLabels(t)[type]}
                  {countWith({ type })}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('webComponents.fileBrowser.modified', 'Modified')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={filters.modified}
              onValueChange={(modified) => onFiltersChange({ ...filters, modified: modified as FileModified })}
            >
              {MODIFIED_OPTIONS.map((modified) => (
                <DropdownMenuRadioItem key={modified} value={modified}>
                  {modifiedLabels(t)[modified]}
                  {countWith({ modified })}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            {locations.length > 1 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{t('webComponents.fileBrowser.location', 'Location')}</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={filters.location}
                  onValueChange={(location) => onFiltersChange({ ...filters, location })}
                >
                  {locations.map((location) => (
                    <DropdownMenuRadioItem key={location.value} value={location.value}>
                      {location.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </>
            ) : null}
            {filtering ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={clear}>
                  {t('webComponents.fileBrowser.resetFilters', 'Reset filters')}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu defaultOpen={defaultMenuOpen === 'sort'}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="text-po-text">
              {t('webComponents.fileBrowser.sort', 'Sort')}
              <ChevronDownIcon aria-hidden className="size-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-48">
            <DropdownMenuRadioGroup
              value={sortValue}
              onValueChange={(value) => {
                const [nextSort, nextDirection] = value.split(':');
                onSortChange(nextSort as FileSort, nextDirection as FileSortDirection);
              }}
            >
              {SORT_OPTIONS.map((key) => (
                <DropdownMenuRadioItem key={key} value={key}>
                  {sortLabels(t)[key]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="flex-1" />
        <fieldset
          aria-label={t('webComponents.fileBrowser.layout', '{label} layout', { label })}
          className="flex shrink-0 gap-0.5"
        >
          {(
            [
              ['tree', FolderIcon, t('webComponents.fileBrowser.treeView', 'Tree view')],
              ['grid', GridIcon, t('webComponents.fileBrowser.previewView', 'Preview view')],
            ] as const
          ).map(([value, Icon, viewLabel]) => (
            <button
              key={value}
              type="button"
              aria-label={viewLabel}
              title={viewLabel}
              aria-pressed={layout === value}
              onClick={() => onLayoutChange(value)}
              className={`${tabVariants({ active: layout === value })} focus-visible:ring-2 focus-visible:ring-po-green`}
            >
              <Icon aria-hidden className="size-4" />
            </button>
          ))}
        </fieldset>
        {onSearchOpenChange ? (
          <button
            type="button"
            aria-label={t('webComponents.fileBrowser.search', 'Search {label}', { label })}
            title={t('webComponents.fileBrowser.search', 'Search {label}', { label })}
            aria-expanded={searchOpen}
            onClick={() => onSearchOpenChange(!searchOpen)}
            className={`${tabVariants({ active: searchOpen || query !== '' })} focus-visible:ring-2 focus-visible:ring-po-green`}
          >
            <SearchIcon aria-hidden className="size-4" />
          </button>
        ) : null}
      </div>
      {searchOpen && onSearchOpenChange ? (
        <div className="relative shrink-0 px-3 pb-2">
          <SearchIcon aria-hidden className="absolute top-2 left-5 size-4 text-po-dim" />
          <Input
            aria-label={t('webComponents.fileBrowser.search', 'Search {label}', { label })}
            // Opened by the Search button, so typing should land here.
            autoFocus
            placeholder={t('webComponents.fileBrowser.searchPlaceholder', 'Search by name or folder')}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              onQueryChange('');
              onSearchOpenChange(false);
            }}
            className="w-full pl-8"
          />
        </div>
      ) : null}
      {statusOf && newCount + editedCount > 0 ? (
        <div className="flex shrink-0 items-center gap-1 border-b border-po-border-soft px-3 pb-2">
          {newCount > 0 ? (
            <Button
              variant="ghost"
              size="xs"
              aria-pressed={filters.status === 'new'}
              onClick={() => toggleStatus('new')}
              className={filters.status === 'new' ? 'bg-po-tint-green text-po-green' : 'text-po-text'}
            >
              {t('webComponents.fileBrowser.newCount', '{count} new', { count: newCount })}
            </Button>
          ) : null}
          {editedCount > 0 ? (
            <Button
              variant="ghost"
              size="xs"
              aria-pressed={filters.status === 'edited'}
              onClick={() => toggleStatus('edited')}
              className={filters.status === 'edited' ? 'bg-po-tint-green text-po-green' : 'text-po-text'}
            >
              {t('webComponents.fileBrowser.editedCount', '{count} edited', { count: editedCount })}
            </Button>
          ) : null}
          <span className="flex-1" />
          {onMarkAllViewed ? (
            <Button variant="ghost" size="xs" onClick={onMarkAllViewed} className="text-po-dim">
              {t('webComponents.fileBrowser.markAllViewed', 'Mark all viewed')}
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="shrink-0 border-b border-po-border-soft" />
      )}
      <div ref={inventory} className="min-h-0 flex-1 overflow-auto">
        {error ? (
          // A failed refresh keeps the files the person already sees and says so above them.
          <EmptyState
            size="compact"
            surface="plain"
            tone="error"
            title={
              items.length > 0
                ? t('webComponents.fileBrowser.refreshFailed', "Couldn't refresh the file list")
                : t('webComponents.fileBrowser.loadFailed', "Couldn't load the file list")
            }
            description={
              items.length > 0 ? t('webComponents.fileBrowser.lastSeen', 'These are the files Po saw last.') : error
            }
            action={
              onRetry ? { label: t('webComponents.fileBrowser.tryAgain', 'Try again'), onAction: onRetry } : undefined
            }
            className="px-1 py-2"
          />
        ) : null}
        {loading ? (
          <output className="block px-4 py-3 text-sm text-po-dim">
            {t('webComponents.fileBrowser.loading', 'Loading files...')}
          </output>
        ) : null}
        {!loading && !error && items.length === 0 && emptyDescription ? (
          <EmptyState
            size="compact"
            surface="plain"
            icon={<FolderIcon />}
            title={t('webComponents.fileBrowser.emptyTitle', 'Nothing here yet')}
            description={emptyDescription}
            className="px-1 py-2"
          />
        ) : null}
        {!loading && items.length > 0 && filtered.length === 0 ? (
          <EmptyState
            size="compact"
            surface="plain"
            icon={<SearchIcon />}
            title={t('webComponents.fileBrowser.noMatch', 'No files match')}
            secondaryAction={{ label: t('webComponents.fileBrowser.clearFilters', 'Clear filters'), onAction: clear }}
            className="px-1 py-2"
          />
        ) : null}
        <div className={layout === 'grid' ? 'grid grid-cols-2 gap-2 p-3' : 'flex flex-col py-1'}>
          {rows.map((row) => {
            if (row.kind === 'dir') {
              const unviewed = unviewedUnder(row.path);
              return (
                <button
                  key={row.path}
                  type="button"
                  data-file-row
                  aria-expanded={row.open}
                  onClick={() => onToggleFolder(row.path)}
                  onKeyDown={(event) => {
                    moveFocus(event);
                    if ((event.key === 'ArrowRight' && !row.open) || (event.key === 'ArrowLeft' && row.open)) {
                      event.preventDefault();
                      onToggleFolder(row.path);
                    }
                  }}
                  className="flex min-h-9 items-center gap-2 px-3 py-1.5 text-left hover:bg-po-panel focus-visible:ring-2 focus-visible:ring-po-green focus-visible:ring-inset"
                >
                  {Array.from({ length: row.depth }, (_, index) => (
                    <span key={index} className="w-3 shrink-0" />
                  ))}
                  {row.open ? (
                    <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
                  ) : (
                    <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
                  )}
                  <FolderIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
                  <span className="min-w-0 flex-1 truncate text-base font-medium">{row.name}</span>
                  {unviewed > 0 ? (
                    <span className="shrink-0 text-sm font-semibold text-po-green">
                      {t('webComponents.fileBrowser.unviewedCount', '{count} unviewed', { count: unviewed })}
                    </span>
                  ) : (
                    <span className="shrink-0 text-sm text-po-dim">
                      {row.count === 1
                        ? t('webComponents.fileBrowser.fileCountOne', '{count} file', { count: row.count })
                        : t('webComponents.fileBrowser.fileCountMany', '{count} files', { count: row.count })}
                    </span>
                  )}
                </button>
              );
            }
            const status = statuses.get(row.item.path);
            const unseen = status === 'new' || status === 'edited';
            const open = openPath === row.item.path;
            const Icon = fileKind(row.item.path) === 'Image' ? ImageIcon : FileIcon;
            const drag = itemDrag?.(row.item);
            return (
              <div key={row.item.path} className={layout === 'grid' ? 'relative min-w-0' : 'flex min-w-0 items-center'}>
                <button
                  type="button"
                  data-file-row
                  data-file-path={row.item.path}
                  data-status={status}
                  aria-current={open ? 'true' : undefined}
                  title={row.item.path}
                  onClick={() => onOpen(row.item)}
                  draggable={drag ? true : undefined}
                  onDragStart={
                    drag
                      ? (event) => {
                          for (const [type, value] of Object.entries(drag)) event.dataTransfer.setData(type, value);
                          event.dataTransfer.effectAllowed = 'copy';
                        }
                      : undefined
                  }
                  onKeyDown={moveFocus}
                  className={`${
                    layout === 'grid'
                      ? 'flex w-full min-w-0 flex-col gap-1.5 rounded-md border p-2 text-left'
                      : 'flex min-h-9 min-w-0 flex-1 items-center gap-2 border-l-2 px-3 py-1.5 text-left'
                  } ${open ? 'border-po-green bg-po-panel' : layout === 'grid' ? 'border-po-border-soft hover:bg-po-panel' : 'border-transparent hover:bg-po-panel'} focus-visible:ring-2 focus-visible:ring-po-green focus-visible:ring-inset`}
                >
                  {layout === 'grid' ? (
                    <span className="relative flex h-24 w-full items-center justify-center overflow-hidden rounded-sm bg-po-deep text-po-dim">
                      {renderThumbnail?.(row.item) ?? <Icon aria-hidden className="size-8" />}
                      <span className="absolute top-1 left-1">
                        <StatusMark status={status} />
                      </span>
                    </span>
                  ) : (
                    <>
                      {Array.from({ length: row.depth }, (_, index) => (
                        <span key={index} className="w-3 shrink-0" />
                      ))}
                      <span className="w-3.5 shrink-0" />
                      <Icon aria-hidden className="size-4 shrink-0 text-po-dim" />
                    </>
                  )}
                  <span className="flex w-full min-w-0 flex-1 items-center gap-2">
                    <span
                      className={`min-w-0 flex-1 truncate text-base ${unseen ? 'font-semibold text-po-hi' : 'text-po-text'}`}
                    >
                      {row.item.name}
                    </span>
                    {layout === 'grid' ? (
                      <span className="sr-only">
                        <StatusMark status={status === 'viewed' ? status : undefined} />
                      </span>
                    ) : (
                      <StatusMark status={status} />
                    )}
                    <FileAge modifiedAt={row.item.modifiedAt} now={now} />
                  </span>
                </button>
                {renderRowActions ? (
                  <div className={layout === 'grid' ? 'absolute top-2 right-2' : 'shrink-0 pr-2'}>
                    {renderRowActions(row.item)}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
      <footer
        data-testid="file-browser-count"
        aria-live="polite"
        className="shrink-0 border-t border-po-border-soft px-4 py-2 text-sm text-po-dim"
      >
        {filtering
          ? items.length === 1
            ? t('webComponents.fileBrowser.filteredCountOne', '{shown} of {count} file', {
                shown: filtered.length,
                count: items.length,
              })
            : t('webComponents.fileBrowser.filteredCountMany', '{shown} of {count} files', {
                shown: filtered.length,
                count: items.length,
              })
          : items.length === 1
            ? t('webComponents.fileBrowser.fileCountOne', '{count} file', { count: items.length })
            : t('webComponents.fileBrowser.fileCountMany', '{count} files', { count: items.length })}
      </footer>
    </section>
  );
}

/** Compact ages update their text node without rendering the inventory. */
export function FileAge({ modifiedAt, now }: { modifiedAt: number; now: number }) {
  const ref = useRef<HTMLTimeElement>(null);
  useEffect(() => {
    const timer = setInterval(() => {
      const node = ref.current?.firstChild;
      if (node) node.nodeValue = ageLabel(modifiedAt, Date.now());
    }, 60_000);
    return () => clearInterval(timer);
  }, [modifiedAt]);
  return (
    <time ref={ref} dateTime={new Date(modifiedAt).toISOString()} className="shrink-0 text-sm text-po-dim">
      {ageLabel(modifiedAt, now)}
    </time>
  );
}
