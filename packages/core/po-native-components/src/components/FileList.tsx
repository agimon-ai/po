import { useT } from '@agimon-ai/po-core/native';
import {
  fileKind,
  isFileLayout,
  sizeLabel,
  type FileItem,
  type FileKind,
  type FileLayout,
  type FileModified,
  type FileSort,
  type FileSortDirection,
  type FileTreeRow,
} from '@agimon-ai/po-web-components/text';
import { type ComponentRef, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { FlatList, ScrollView, Text, View, type ListViewToken } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  FileIcon,
  FolderIcon,
  ImageIcon,
  SearchIcon,
  SlidersIcon,
} from '../icons/icons';
import { fileKindLabel } from '../lib/fileKindLabel';
import { fontOf } from '../lib/fonts';
import { Button } from './Button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './DropdownMenu';
import { EmptyState } from './EmptyState';
import { Input } from './Input';
import { SegmentedControl } from './SegmentedControl';
import { Sheet, SheetContent } from './Sheet';
import { SheetList } from './SheetList';

export interface FileBrowserControls {
  layout: FileLayout;
  onLayoutChange: (layout: FileLayout) => void;
  query: string;
  onQueryChange: (query: string) => void;
  type: FileKind | 'any';
  onTypeChange: (type: FileKind | 'any') => void;
  modified: FileModified;
  onModifiedChange: (modified: FileModified) => void;
  sort: FileSort;
  onSortChange: (sort: FileSort) => void;
  direction: FileSortDirection;
  onDirectionChange: (direction: FileSortDirection) => void;
  rows: readonly FileTreeRow[];
  onToggleDirectory: (path: string) => void;
  selected?: FileItem;
  onSelect: (item: FileItem) => void;
  onCloseSelection: () => void;
  totalCount: number;
  onViewableImagesChange?: (paths: readonly string[]) => void;
  /** A loaded thumbnail or a placeholder for an image file; `compact` is a list row's small square. */
  renderImage?: (item: FileItem, compact: boolean) => ReactNode;
  /** Drawn first in the list, above the controls, such as the native dock's tab strip. */
  header?: ReactNode;
  /** Inside a bottom sheet with no scroll view of its own: the list is the sheet's only scroll owner. */
  sheet?: boolean;
  /** Optional owner actions rendered inside the file selection sheet above Close / Open. */
  renderSelectionActions?: (item: FileItem) => ReactNode;
}

export interface FileListProps {
  items: readonly FileItem[];
  onOpen: (path: string) => void;
  loading?: boolean;
  error?: string;
  /** Offered beside a failed read as Try again. */
  onRetry?: () => void;
  /** Names the list for search and layout, such as "artifacts" or "Personal". */
  label: string;
  /** Guidance under the empty card's title: why the list is empty and what fills it. */
  emptyText: string;
  grid?: boolean;
  browser?: FileBrowserControls;
}

/** A folder of files on the phone: recent rows, or a browser with layouts, filters and a swipeable selection. Presentation only. */
export function FileList({
  items,
  onOpen,
  loading,
  error,
  onRetry,
  grid = false,
  browser,
  label,
  emptyText,
}: FileListProps) {
  const t = useT();
  if (browser)
    return (
      <FileBrowserList
        label={label}
        emptyText={emptyText}
        items={items}
        onOpen={onOpen}
        loading={loading}
        error={error}
        onRetry={onRetry}
        browser={browser}
      />
    );
  return (
    <View testID={grid ? 'file-list-grid' : 'file-list-recent'} style={styles.list}>
      {error ? <ListFailure error={error} retained={items.length > 0} onRetry={onRetry} /> : null}
      {loading ? <Text style={styles.meta}>{t('nativeComponents.fileList.loading', 'Loading files...')}</Text> : null}
      {!loading && !error && items.length === 0 ? (
        <EmptyState
          size="compact"
          surface="plain"
          icon={<FolderIcon size={16} />}
          title={t('nativeComponents.fileList.emptyTitle', 'Nothing here yet')}
          description={emptyText}
        />
      ) : null}
      {items.map((item) => (
        <Button
          key={item.path}
          variant={grid ? 'outline' : 'ghost'}
          size="card"
          accessibilityLabel={t('nativeComponents.fileList.open', 'Open {path}', { path: item.path })}
          testID={`file-${item.path}`}
          onPress={() => onOpen(item.path)}
          style={styles.item}
        >
          <FileIcon size={18} color="dim" />
          <View style={styles.label}>
            <Text numberOfLines={1} style={styles.name}>
              {item.name}
            </Text>
            {grid || item.path !== item.name ? (
              <Text numberOfLines={1} style={styles.path}>
                {item.path}
              </Text>
            ) : null}
            {grid ? <Text style={styles.meta}>{sizeLabel(item.size)}</Text> : null}
          </View>
        </Button>
      ))}
    </View>
  );
}

type Translate = ReturnType<typeof useT>;
const layoutOptions = (t: Translate) => [
  { value: 'tree', label: t('nativeComponents.fileList.layout.tree', 'Tree') },
  { value: 'list', label: t('nativeComponents.fileList.layout.list', 'List') },
  { value: 'grid', label: t('nativeComponents.fileList.layout.grid', 'Grid') },
];
const TYPES = ['any', 'Markdown', 'Image', 'Code', 'Web page', 'Data', 'Document', 'Other'] as const;
const modifiedOptions = (t: Translate) =>
  [
    { value: 'any', label: t('nativeComponents.fileList.modified.any', 'Any time') },
    { value: 'today', label: t('nativeComponents.fileList.modified.today', 'Today') },
    { value: '7days', label: t('nativeComponents.fileList.modified.7days', 'Last 7 days') },
    { value: '30days', label: t('nativeComponents.fileList.modified.30days', 'Last 30 days') },
  ] as const;
const sortOptions = (t: Translate) =>
  [
    { value: 'name', label: t('nativeComponents.fileList.sort.name', 'Name') },
    { value: 'modified', label: t('nativeComponents.fileList.sort.modified', 'Modified') },
    { value: 'size', label: t('nativeComponents.fileList.sort.size', 'Size') },
  ] as const;
const ROW_HEIGHT = 48;
const IMAGE_VIEWABILITY = { itemVisiblePercentThreshold: 1 };
/** Past this the dots stop reading as positions; the counter beside the name still does. */
const MAX_DOTS = 7;
const PREVIEW_HEIGHT = 320;

/** A failed read: kept files stay listed under it, as the approved RetainedContent target shows. */
function ListFailure({ error, retained, onRetry }: { error: string; retained: boolean; onRetry?: () => void }) {
  const t = useT();
  return (
    <EmptyState
      size="compact"
      surface="plain"
      tone="error"
      title={
        retained
          ? t('nativeComponents.fileList.refreshFailed', "Couldn't refresh the file list")
          : t('nativeComponents.fileList.loadFailed', "Couldn't load the file list")
      }
      description={retained ? t('nativeComponents.fileList.lastSeen', 'These are the files Po saw last.') : error}
      action={onRetry ? { label: t('nativeComponents.fileList.retry', 'Try again'), onAction: onRetry } : undefined}
    />
  );
}

function FileBrowserList({
  items,
  onOpen,
  loading,
  error,
  onRetry,
  browser: b,
  label,
  emptyText,
}: FileListProps & { browser: FileBrowserControls }) {
  const t = useT();
  const LAYOUTS = layoutOptions(t);
  const MODIFIED = modifiedOptions(t);
  const SORTS = sortOptions(t);
  const grid = b.layout === 'grid';
  const onViewableImagesChange = b.onViewableImagesChange;
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: (Omit<ListViewToken, 'item'> & { item: FileTreeRow })[] }) => {
      onViewableImagesChange?.(
        viewableItems.flatMap(({ item, isViewable }) =>
          isViewable && item.kind === 'file' && fileKind(item.item.path) === 'Image' ? [item.item.path] : [],
        ),
      );
    },
    [onViewableImagesChange],
  );
  const rows: readonly FileTreeRow[] =
    b.layout === 'tree' ? b.rows : items.map((item) => ({ kind: 'file', item, depth: 0 }));
  // Prev and next step through the files the person can see, in the order they see them.
  const files = rows.flatMap((row) => (row.kind === 'file' ? [row.item] : []));
  const at = b.selected ? files.findIndex((file) => file.path === b.selected?.path) : -1;
  const List = b.sheet ? SheetList<FileTreeRow> : FlatList<FileTreeRow>;
  const list = (
    <List
      {...(b.sheet ? { embedded: true } : {})}
      key={b.layout}
      testID="file-list-browser"
      onViewableItemsChanged={onViewableItemsChanged}
      viewabilityConfig={IMAGE_VIEWABILITY}
      data={loading ? [] : rows}
      numColumns={grid ? 2 : 1}
      columnWrapperStyle={grid ? styles.columns : undefined}
      keyExtractor={(row) => (row.kind === 'dir' ? `dir:${row.path}` : row.item.path)}
      keyboardShouldPersistTaps="handled"
      ListHeaderComponent={
        <>
          {b.header}
          <View style={styles.head}>
            <SegmentedControl
              accessibilityLabel={t('nativeComponents.fileList.layoutLabel', '{label} layout', { label })}
              options={LAYOUTS}
              value={b.layout}
              onValueChange={(value) => {
                if (isFileLayout(value)) b.onLayoutChange(value);
              }}
            />
            <View style={styles.toolbar}>
              <View style={styles.search}>
                <SearchIcon size={18} />
                <Input
                  variant="bare"
                  accessibilityLabel={t('nativeComponents.fileList.search', 'Search {label}', { label })}
                  placeholder={t('nativeComponents.fileList.search', 'Search {label}', { label })}
                  value={b.query}
                  onChangeText={b.onQueryChange}
                  style={styles.searchInput}
                  autoCapitalize="none"
                />
              </View>
              <DropdownMenu>
                <DropdownMenuTrigger
                  variant="outline"
                  accessibilityLabel={t('nativeComponents.fileList.filters', 'Filters')}
                >
                  <SlidersIcon />
                  {t('nativeComponents.fileList.filters', 'Filters')}
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuLabel>{t('nativeComponents.fileList.typeHeading', 'Type')}</DropdownMenuLabel>
                  {TYPES.map((type) => (
                    <DropdownMenuCheckboxItem
                      key={type}
                      checked={b.type === type}
                      onCheckedChange={() => b.onTypeChange(type)}
                    >
                      {type === 'any' ? t('nativeComponents.fileList.allTypes', 'All types') : fileKindLabel(type, t)}
                    </DropdownMenuCheckboxItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>{t('nativeComponents.fileList.sort.modified', 'Modified')}</DropdownMenuLabel>
                  {MODIFIED.map(({ value, label }) => (
                    <DropdownMenuCheckboxItem
                      key={value}
                      checked={b.modified === value}
                      onCheckedChange={() => b.onModifiedChange(value)}
                    >
                      {label}
                    </DropdownMenuCheckboxItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel>{t('nativeComponents.fileList.sortHeading', 'Sort')}</DropdownMenuLabel>
                  {SORTS.map(({ value, label }) => (
                    <DropdownMenuCheckboxItem
                      key={value}
                      checked={b.sort === value}
                      onCheckedChange={() => b.onSortChange(value)}
                    >
                      {label}
                    </DropdownMenuCheckboxItem>
                  ))}
                  <DropdownMenuCheckboxItem
                    checked={b.direction === 'asc'}
                    onCheckedChange={() => b.onDirectionChange('asc')}
                  >
                    {t('nativeComponents.fileList.ascending', 'Ascending')}
                  </DropdownMenuCheckboxItem>
                  <DropdownMenuCheckboxItem
                    checked={b.direction === 'desc'}
                    onCheckedChange={() => b.onDirectionChange('desc')}
                  >
                    {t('nativeComponents.fileList.descending', 'Descending')}
                  </DropdownMenuCheckboxItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </View>
            <View style={styles.chips}>
              {b.query ? (
                <Button
                  variant="outline"
                  accessibilityLabel={t('nativeComponents.fileList.removeSearch', 'Remove search filter')}
                  onPress={() => b.onQueryChange('')}
                >
                  {t('nativeComponents.fileList.searchChip', 'Search: {query}', { query: b.query })}
                  <CloseIcon />
                </Button>
              ) : null}
              {b.type !== 'any' ? (
                <Button
                  variant="outline"
                  accessibilityLabel={t('nativeComponents.fileList.removeType', 'Remove type filter')}
                  onPress={() => b.onTypeChange('any')}
                >
                  {fileKindLabel(b.type, t)}
                  <CloseIcon />
                </Button>
              ) : null}
              {b.modified !== 'any' ? (
                <Button
                  variant="outline"
                  accessibilityLabel={t('nativeComponents.fileList.removeModified', 'Remove modified filter')}
                  onPress={() => b.onModifiedChange('any')}
                >
                  {MODIFIED.find((option) => option.value === b.modified)?.label}
                  <CloseIcon />
                </Button>
              ) : null}
            </View>
            {error ? <ListFailure error={error} retained={items.length > 0} onRetry={onRetry} /> : null}
            {loading ? (
              <Text style={styles.meta}>{t('nativeComponents.fileList.loading', 'Loading files...')}</Text>
            ) : null}
          </View>
        </>
      }
      ListEmptyComponent={
        loading || error ? undefined : b.totalCount ? (
          <EmptyState
            size="compact"
            surface="plain"
            icon={<SearchIcon size={16} />}
            title={t('nativeComponents.fileList.noMatch', 'No files match')}
            secondaryAction={{
              label: t('nativeComponents.fileList.clearFilters', 'Clear filters'),
              onAction: () => {
                b.onQueryChange('');
                b.onTypeChange('any');
                b.onModifiedChange('any');
              },
            }}
            style={styles.inset}
          />
        ) : (
          <EmptyState
            size="compact"
            surface="plain"
            icon={<FolderIcon size={16} />}
            title={t('nativeComponents.fileList.emptyTitle', 'Nothing here yet')}
            description={emptyText}
            style={styles.inset}
          />
        )
      }
      renderItem={({ item: row }) => {
        if (row.kind === 'dir')
          return (
            <Button
              variant="ghost"
              style={[styles.row, styles.indent(row.depth)]}
              accessibilityLabel={
                row.open
                  ? t('nativeComponents.fileList.collapse', 'Collapse {path}', { path: row.path })
                  : t('nativeComponents.fileList.expand', 'Expand {path}', { path: row.path })
              }
              accessibilityState={{ expanded: row.open }}
              onPress={() => b.onToggleDirectory(row.path)}
            >
              {row.open ? <ChevronDownIcon /> : <ChevronRightIcon />}
              <FolderIcon />
              <Text numberOfLines={1} style={[styles.name, styles.label]}>
                {row.name}
              </Text>
              <Text style={styles.meta}>{row.count}</Text>
            </Button>
          );
        const item = row.item;
        const image = fileKind(item.path) === 'Image';
        const selected = b.selected?.path === item.path;
        return (
          <Button
            variant="ghost"
            size="card"
            testID={`file-${item.path}`}
            accessibilityLabel={t('nativeComponents.fileList.select', 'Select {path}', { path: item.path })}
            accessibilityState={{ selected }}
            onPress={() => b.onSelect(item)}
            style={[grid ? styles.tile : styles.row, selected && styles.selected, !grid && styles.indent(row.depth)]}
          >
            {b.layout === 'tree' ? <View accessible={false} style={styles.chevronGutter} /> : null}
            {grid ? (
              <View style={styles.thumbnail}>
                {image && b.renderImage ? (
                  b.renderImage(item, false)
                ) : image ? (
                  <ImageIcon size={28} />
                ) : (
                  <FileIcon size={28} />
                )}
              </View>
            ) : (
              // Every file row keeps the same slot, so names line up whether or not a picture loaded.
              <View style={styles.rowThumbnail}>
                {image && b.renderImage ? (
                  b.renderImage(item, true)
                ) : image ? (
                  <ImageIcon size={18} />
                ) : (
                  <FileIcon size={18} />
                )}
              </View>
            )}
            <View style={styles.label}>
              <Text numberOfLines={1} style={styles.name}>
                {item.name}
              </Text>
              <Text numberOfLines={1} style={styles.path}>
                {item.path}
              </Text>
            </View>
            <Text style={styles.meta}>{sizeLabel(item.size)}</Text>
          </Button>
        );
      }}
      ListFooterComponent={
        <View style={styles.foot}>
          <Text style={styles.meta}>
            {t('nativeComponents.fileList.count', '{shown} of {total} files', {
              shown: items.length,
              total: b.totalCount,
            })}
          </Text>
        </View>
      }
    />
  );
  return (
    <>
      {list}
      <Sheet
        open={b.selected !== undefined}
        onOpenChange={(open) => {
          if (!open) b.onCloseSelection();
        }}
      >
        <SheetContent>
          {b.selected ? (
            <View style={styles.foot}>
              <View style={styles.selection} testID="file-selection">
                <View style={styles.titleRow}>
                  <Text accessibilityRole="header" numberOfLines={1} style={[styles.name, styles.label]}>
                    {b.selected.name}
                  </Text>
                  {files.length > 1 ? (
                    <Text accessibilityLiveRegion="polite" style={styles.meta}>
                      {t('nativeComponents.fileList.position', '{index} of {total}', {
                        index: Math.max(0, at) + 1,
                        total: files.length,
                      })}
                    </Text>
                  ) : null}
                </View>
                <SelectionSlides
                  files={at < 0 ? [b.selected] : files}
                  selected={b.selected}
                  onSelect={b.onSelect}
                  renderImage={b.renderImage}
                />
                <Text numberOfLines={2} style={styles.path}>
                  {b.selected.path}
                </Text>
                <Text style={styles.meta}>
                  {fileKindLabel(fileKind(b.selected.path), t)} · {sizeLabel(b.selected.size)}
                </Text>
                {b.renderSelectionActions?.(b.selected)}
                <View style={styles.actions}>
                  <Button variant="outline" onPress={b.onCloseSelection}>
                    {t('nativeComponents.fileList.close', 'Close')}
                  </Button>
                  <Button
                    variant="primary"
                    onPress={() => {
                      if (b.selected) {
                        b.onCloseSelection();
                        onOpen(b.selected.path);
                      }
                    }}
                  >
                    {t('nativeComponents.fileList.openAction', 'Open')}
                  </Button>
                </View>
              </View>
            </View>
          ) : null}
        </SheetContent>
      </Sheet>
    </>
  );
}

/** The selected file large; swiping and the arrows select its neighbours in the list. */
function SelectionSlides({
  files,
  selected,
  onSelect,
  renderImage,
}: {
  files: readonly FileItem[];
  selected: FileItem;
  onSelect: (item: FileItem) => void;
  renderImage?: FileBrowserControls['renderImage'];
}) {
  const t = useT();
  const index = Math.max(
    0,
    files.findIndex((file) => file.path === selected.path),
  );
  // A horizontal scroller does not stretch its pages, so each page takes the measured width.
  const [width, setWidth] = useState(0);
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const placed = useRef(false);
  useEffect(() => {
    if (width === 0) return;
    // Opening lands on the tapped file; later steps glide.
    scroller.current?.scrollTo({ x: index * width, animated: placed.current });
    placed.current = true;
  }, [index, width]);
  const step = (by: number) => {
    const next = files[index + by];
    if (next) onSelect(next);
  };
  return (
    <View>
      <ScrollView
        ref={scroller}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        onMomentumScrollEnd={(event) => {
          if (width > 0) step(Math.round(event.nativeEvent.contentOffset.x / width) - index);
        }}
        style={styles.preview}
      >
        {files.map((file, page) => (
          <View
            key={file.path}
            accessibilityElementsHidden={page !== index}
            importantForAccessibility={page === index ? 'auto' : 'no-hide-descendants'}
            style={[styles.page, { width }]}
          >
            {/* ponytail: only the open page and its neighbours mount; a long list never reads every picture. */}
            {Math.abs(page - index) > 1 ? null : fileKind(file.path) !== 'Image' ? (
              <FileIcon size={28} />
            ) : renderImage ? (
              renderImage(file, false)
            ) : (
              <ImageIcon size={28} />
            )}
          </View>
        ))}
      </ScrollView>
      {files.length > 1 ? (
        <>
          <Button
            variant="ghost"
            size="icon-md"
            accessibilityLabel={t('nativeComponents.fileList.previous', 'Previous file')}
            disabled={index === 0}
            onPress={() => step(-1)}
            style={[styles.arrow, styles.previous]}
          >
            <View style={styles.flip}>
              <ChevronRightIcon size={18} color="hi" />
            </View>
          </Button>
          <Button
            variant="ghost"
            size="icon-md"
            accessibilityLabel={t('nativeComponents.fileList.next', 'Next file')}
            disabled={index === files.length - 1}
            onPress={() => step(1)}
            style={[styles.arrow, styles.next]}
          >
            <ChevronRightIcon size={18} color="hi" />
          </Button>
        </>
      ) : null}
      {files.length > 1 && files.length <= MAX_DOTS ? (
        <View accessible={false} style={styles.dots}>
          {files.map((file, page) => (
            <View key={file.path} style={[styles.dot, page === index && styles.dotActive]} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  head: { gap: theme.spacing(3), padding: theme.spacing(4), paddingBottom: theme.spacing(3) },
  foot: { gap: theme.spacing(3), padding: theme.spacing(4), paddingTop: theme.spacing(3) },
  inset: { paddingHorizontal: theme.spacing(4) },
  toolbar: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  search: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.DEFAULT,
    backgroundColor: theme.colors.deep,
  },
  searchInput: { flex: 1 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  row: {
    marginHorizontal: theme.spacing(4),
    marginBottom: theme.spacing(2),
    // A file row holds two lines; a fixed height pressed them against the border.
    minHeight: ROW_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-start',
    gap: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    borderRadius: theme.borderRadius.DEFAULT,
    paddingVertical: theme.spacing(2),
    paddingRight: theme.spacing(3),
  },
  // Tree depth adds to the row's own inset; replacing it put the icon against the border.
  indent: (depth: number) => ({ paddingLeft: theme.spacing(3) + depth * 16 }),
  chevronGutter: { width: 16 },
  columns: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(4) },
  tile: {
    flex: 1,
    maxWidth: '50%',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    marginBottom: theme.spacing(2),
  },
  thumbnail: {
    height: 96,
    backgroundColor: theme.colors.deep,
    borderRadius: theme.borderRadius.DEFAULT,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowThumbnail: {
    width: 40,
    height: 40,
    borderRadius: theme.borderRadius.sm,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  selected: { backgroundColor: theme.colors['tint-green'], borderColor: theme.colors['edge-green'] },
  selection: {
    flexShrink: 0,
    padding: theme.spacing(3),
    gap: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.DEFAULT,
    backgroundColor: theme.colors.panel,
  },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing(2) },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  preview: {
    height: PREVIEW_HEIGHT,
    backgroundColor: theme.colors.deep,
    borderRadius: theme.borderRadius.DEFAULT,
  },
  page: { height: PREVIEW_HEIGHT, alignItems: 'center', justifyContent: 'center' },
  arrow: {
    position: 'absolute',
    top: PREVIEW_HEIGHT / 2 - 22,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: theme.colors.panel,
  },
  previous: { left: theme.spacing(2) },
  next: { right: theme.spacing(2) },
  flip: { transform: [{ rotate: '180deg' }] },
  dots: { flexDirection: 'row', justifyContent: 'center', gap: theme.spacing(2), paddingTop: theme.spacing(2) },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: theme.colors.faint },
  dotActive: { backgroundColor: theme.colors.green },
  list: { gap: theme.spacing(2) },
  // The card size stacks its children; a recent row reads like the browser's list row instead.
  item: {
    minHeight: 44,
    flexDirection: 'row',
    justifyContent: 'flex-start',
    alignItems: 'center',
    gap: theme.spacing(3),
  },
  label: { flex: 1, gap: theme.spacing(1), minWidth: 0 },
  name: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: '600',
    fontSize: theme.fontSize.base,
    color: theme.colors.text,
  },
  path: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
}));
