import {
  PO_CLOUD_HOST_ID,
  useT,
  type SpaceHandoffOutcome,
  type SpaceTransportBinding,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import {
  ArrowLeftIcon,
  Button,
  ChevronDownIcon,
  CopyButton,
  DEFAULT_FILE_BROWSER_FILTERS,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  FileBrowser,
  FileIcon,
  FilePreview,
  KebabIcon,
  LoadingState,
  MediaPreview,
  type FileBrowserFilters,
  type FileBrowserLayout,
  type FileItem,
  type FileSort,
  type FileSortDirection,
  type FileTextPreview,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import {
  type ChangeEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react';

import { SPACE_REFRESH_MS } from '../../../constants/space';
import { SpaceApiError, SpaceDenied } from '../../../dataTypes/spaceApiErrors';
import type { SpaceFolder, SpacePickerSession, SpaceSummary, SpaceTrashEntry } from '../../../types/space';
import { disambiguateHostLabels } from '../_lib/hostLabel';
import {
  createCustomSpace,
  createSpaceFolder,
  deleteCustomSpace,
  deleteSpaceEntry,
  fetchSpaceFiles,
  fetchSpacePreview,
  fetchSpaces,
  fetchSpaceTrash,
  loadSpaceImage,
  moveSpaceEntry,
  purgeSpaceTrash,
  querySpacePickerSessions,
  readSpaceText,
  renameCustomSpace,
  renameSpaceEntry,
  restoreSpaceTrash,
  spaceBlob,
  writeSpaceFile,
} from '../_lib/spaceApi';
import { isReadOnlyError } from '../_lib/spaceDenied';
import {
  beginDraftLoad,
  beginDraftSave,
  clearDraft,
  completeDraftLoad,
  completeDraftSave,
  discardDraft,
  editDraftText,
  failDraftLoad,
  failDraftSave,
  getSpaceDraft,
  hasAnyDirtySpaceDraft,
  isDraftOwnerCurrent,
  isSpaceDraftDirty,
  markDraftAccessState,
  rebaseDraftForKeepMine,
  reconcileListingRevision,
  reloadDraftFromRemote,
  seedCreatedDraft,
  spaceDraftKey,
  spaceRevisionKey,
  spacePageDraftStore,
  syncDraftOwner,
  type SpacePageDraftEntry,
} from '../_lib/spacePageDraft';
import {
  buildSpacePageTree,
  isMarkdownPagePath,
  nextCopyPath,
  nextUntitledPath,
  pageTitleFromPath,
  subpageFolderForPage,
  type SpacePageNode,
} from '../_lib/spacePages';
import { sha256Hex } from '../_lib/spaceSha256';
import { parseSpaceReference, spaceLabel, spaceReference } from '../_lib/spaceView';
import {
  OpenInSessionDialog,
  SpaceCreateItemDialog,
  SpaceDeleteDialog,
  SpaceDirtyDeleteDialog,
  SpaceMoveItemDialog,
  SpaceNameDialog,
  SpaceRenameItemDialog,
  SpaceTemplateDialog,
  SpaceTrashDialog,
  SpaceUnsavedGuardDialog,
} from './SpaceDialogs';
import { SpacePageEditor, type SpaceEditorMode } from './SpacePageEditor';
import { SpacePageTree } from './SpacePageTree';

const PERSONAL: SpaceSummary = {
  id: 'personal',
  label: 'Personal',
  kind: 'personal',
  capabilities: {
    renameSpace: false,
    deleteSpace: false,
    writeFiles: true,
    deleteFiles: true,
    moveIn: true,
    moveOut: true,
  },
};
const COPIED_MS = 2000;

export interface SpaceUndoBanner {
  readonly hostId: string;
  readonly entry: SpaceTrashEntry;
}

export interface SpaceHandoffBanner {
  readonly kind: 'preview-only' | 'failed';
  readonly message: string;
  readonly sessionId?: string;
}

export type SpaceViewMode = 'pages' | 'files';

export interface SpaceViewProps {
  renderPageHeader?: WebPluginSlotProps['renderPageHeader'];
  spaces: readonly SpaceSummary[];
  space: string;
  onSpaceChange: (space: string) => void;
  hostLabel?: string;
  pageHosts?: readonly { readonly id: string; readonly label: string }[];
  activeHostId?: string;
  onSwitchHost?: (hostId: string) => void;
  viewMode?: SpaceViewMode;
  onViewModeChange?: (mode: SpaceViewMode) => void;
  items: readonly FileItem[];
  folders?: readonly SpaceFolder[];
  loading?: boolean;
  error?: string;
  /** The computer refused this space: no names, no preview, only Try again. */
  denied?: boolean;
  now: number;
  onRetry?: () => void;
  onOpen: (item: FileItem) => void;
  onSelectPage?: (path: string) => void;
  onClosePreview?: () => void;
  path?: string;
  preview?: FileTextPreview;
  previewError?: string;
  /** The open file is no longer listed: said calmly, never as a failure or a deletion. */
  previewMissing?: boolean;
  onPreviewRetry?: () => void;
  previewRetrying?: boolean;
  media?: ReactNode;
  loadImage?: (path: string) => Promise<{ url: string; dispose: () => void; path?: string }>;
  trashCount?: number;
  onOpenTrash?: () => void;
  onCreateSpace?: () => void;
  onRenameSpace?: () => void;
  onDeleteSpace?: () => void;
  onCreatePage?: (parentFolder?: string) => void;
  creatingPage?: boolean;
  onNewFile?: () => void;
  onFromTemplate?: () => void;
  newTriggerRef?: Ref<HTMLButtonElement>;
  onNewFolder?: () => void;
  onUploadFiles?: (files: FileList) => void;
  onOpenInSession?: (filePath: string) => void;
  onRenameItem?: (filePath: string) => void;
  onMoveItem?: (filePath: string) => void;
  onDownloadItem?: (filePath: string) => void;
  onDeleteItem?: (filePath: string) => void;
  draft?: SpacePageDraftEntry;
  dirtyPaths?: ReadonlySet<string>;
  editorMode?: SpaceEditorMode;
  onEditorModeChange?: (mode: SpaceEditorMode) => void;
  autoFocusEditor?: boolean;
  recoveryBusy?: boolean;
  onDraftChange?: (nextText: string) => void;
  onSaveDraft?: () => void;
  onReloadLatest?: () => void;
  onKeepMine?: () => void;
  onSaveAsCopy?: () => void;
  onRecreateHere?: () => void;
  onDiscardDraft?: () => void;
  onRetryDraftLoad?: () => void;
  onRetryAccess?: () => void;
  undoBanner?: SpaceUndoBanner;
  undoBusy?: boolean;
  onUndoDelete?: (entry: SpaceTrashEntry) => void;
  onDismissUndo?: () => void;
  handoffBanner?: SpaceHandoffBanner;
  onOpenCreatedSession?: (sessionId: string) => void;
  onDismissHandoff?: () => void;
}

/** Copies the `@space:<id>/<path>` a person can paste into any session, and says so for two seconds. */
function CopyReference({ space, path }: { space: string; path: string }) {
  const t = useT();
  const [copied, setCopied] = useState<'copied' | 'failed'>();
  useEffect(() => {
    if (copied === undefined) return;
    const timer = setTimeout(() => setCopied(undefined), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={() =>
        void navigator.clipboard.writeText(`@${spaceReference(space, path)}`).then(
          () => setCopied('copied'),
          () => setCopied('failed'),
        )
      }
    >
      {copied === 'copied'
        ? t('space.ui.copied', 'Copied')
        : copied === 'failed'
          ? t('space.ui.copyFailed', "Couldn't copy")
          : t('space.ui.copyReference', 'Copy reference')}
    </Button>
  );
}

export function SpaceNewMenu({
  triggerRef,
  defaultOpen,
  onNewFile,
  onFromTemplate,
  onNewFolder,
  onUpload,
}: {
  triggerRef?: Ref<HTMLButtonElement>;
  defaultOpen?: boolean;
  onNewFile?: () => void;
  onFromTemplate?: () => void;
  onNewFolder?: () => void;
  onUpload?: () => void;
}) {
  const t = useT();
  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger asChild>
        <Button ref={triggerRef} variant="outline" size="sm">
          {t('space.ui.new', '+ New')}
          <ChevronDownIcon aria-hidden className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        {onNewFile ? (
          <DropdownMenuItem onSelect={onNewFile}>{t('space.ui.newFile', 'New file')}</DropdownMenuItem>
        ) : null}
        {onFromTemplate ? (
          <DropdownMenuItem onSelect={onFromTemplate}>{t('space.template.menu', 'From template...')}</DropdownMenuItem>
        ) : null}
        {onNewFolder ? (
          <DropdownMenuItem onSelect={onNewFolder}>{t('space.ui.newFolder', 'New folder')}</DropdownMenuItem>
        ) : null}
        {onUpload ? (
          <DropdownMenuItem onSelect={onUpload}>{t('space.ui.uploadFiles', 'Upload files')}</DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Every space the person may use: a browser on the left, the chosen file on the right. */
export function SpaceView({
  spaces,
  space,
  onSpaceChange,
  hostLabel,
  pageHosts,
  renderPageHeader,
  activeHostId,
  onSwitchHost,
  viewMode = 'pages',
  onViewModeChange,
  items,
  folders = [],
  loading,
  error,
  denied,
  now,
  onRetry,
  onOpen,
  onSelectPage,
  onClosePreview,
  path,
  preview,
  previewError,
  previewMissing,
  onPreviewRetry,
  previewRetrying,
  media,
  loadImage,
  trashCount = 0,
  onOpenTrash,
  onCreateSpace,
  onRenameSpace,
  onDeleteSpace,
  onCreatePage,
  creatingPage,
  onNewFile,
  onFromTemplate,
  newTriggerRef,
  onNewFolder,
  onUploadFiles,
  onOpenInSession,
  onRenameItem,
  onMoveItem,
  onDownloadItem,
  onDeleteItem,
  draft,
  dirtyPaths,
  editorMode = 'preview',
  onEditorModeChange,
  autoFocusEditor,
  recoveryBusy,
  onDraftChange,
  onSaveDraft,
  onReloadLatest,
  onKeepMine,
  onSaveAsCopy,
  onRecreateHere,
  onDiscardDraft,
  onRetryDraftLoad,
  onRetryAccess,
  undoBanner,
  undoBusy,
  onUndoDelete,
  onDismissUndo,
  handoffBanner,
  onOpenCreatedSession,
  onDismissHandoff,
}: SpaceViewProps) {
  const t = useT();
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const [layout, setLayout] = useState<FileBrowserLayout>('tree');
  const [query, setQuery] = useState('');
  const [pageFilter, setPageFilter] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [filters, setFilters] = useState<FileBrowserFilters>(DEFAULT_FILE_BROWSER_FILTERS);
  const [sort, setSort] = useState<FileSort>('modified');
  const [direction, setDirection] = useState<FileSortDirection>('desc');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [internalViewMode, setInternalViewMode] = useState<SpaceViewMode>(viewMode);
  const [internalEditorMode, setInternalEditorMode] = useState<SpaceEditorMode>(editorMode);

  const activeViewMode = onViewModeChange ? viewMode : internalViewMode;
  const setActiveViewMode = onViewModeChange ?? setInternalViewMode;
  const activeEditorMode = onEditorModeChange ? editorMode : internalEditorMode;
  const setActiveEditorMode = onEditorModeChange ?? setInternalEditorMode;

  const [browserSpace, setBrowserSpace] = useState(space);
  if (browserSpace !== space) {
    setBrowserSpace(space);
    setQuery('');
    setPageFilter('');
    setSearchOpen(false);
    setFilters(DEFAULT_FILE_BROWSER_FILTERS);
    setSort('modified');
    setDirection('desc');
    setExpanded(new Set());
  }

  const pageTree = useMemo<readonly SpacePageNode[]>(
    () =>
      buildSpacePageTree(
        items.map((item) => ({
          path: item.path,
          name: item.name,
          size: item.size,
          modifiedAt: item.modifiedAt,
        })),
        folders,
      ),
    [items, folders],
  );

  const currentPageHasChildFolder = useMemo(() => {
    if (!path || !isMarkdownPagePath(path)) return false;
    const findHasChild = (nodes: readonly SpacePageNode[]): boolean => {
      for (const node of nodes) {
        if (node.kind === 'page' && node.path === path) return node.hasChildFolder;
        if (node.children.length > 0 && findHasChild(node.children)) return true;
      }
      return false;
    };
    return findHasChild(pageTree);
  }, [pageTree, path]);

  const currentSpace = spaces.find((entry) => entry.id === space);
  const label = spaceLabel(space, currentSpace?.label ?? space, t);
  const canWrite = currentSpace?.capabilities?.writeFiles ?? space === 'personal';
  const canDelete = currentSpace?.capabilities?.deleteFiles ?? space === 'personal';
  const canRenameSpace = currentSpace?.capabilities?.renameSpace === true;
  const canDeleteSpace = currentSpace?.capabilities?.deleteSpace === true;
  const canMoveOut = currentSpace?.capabilities?.moveOut ?? space === 'personal';
  const multiHost = (pageHosts?.length ?? 0) > 1 && onSwitchHost !== undefined;
  const hostLabelsById = useMemo(
    () =>
      pageHosts
        ? disambiguateHostLabels(pageHosts.map((h) => ({ hostId: h.id, label: h.label })))
        : new Map<string, string>(),
    [pageHosts],
  );
  const resolvedHostLabel =
    (activeHostId ? hostLabelsById.get(activeHostId) : undefined) ??
    hostLabel ??
    activeHostId ??
    t('space.ui.thisComputer', 'This computer');
  const isGenuinelyEmpty = pageTree.length === 0;

  const handleUploadChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files && event.target.files.length > 0 && onUploadFiles) {
      onUploadFiles(event.target.files);
    }
    event.target.value = '';
  };

  const spaceNavigation = (
    <>
      {' '}
      {multiHost ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="text-po-dim" data-testid="space-host-switcher">
              {resolvedHostLabel}
              <ChevronDownIcon aria-hidden className="size-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56">
            <DropdownMenuRadioGroup value={activeHostId ?? ''} onValueChange={onSwitchHost}>
              {pageHosts!.map((host) => (
                <DropdownMenuRadioItem key={host.id} value={host.id}>
                  {hostLabelsById.get(host.id) ?? host.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : hostLabel ? (
        <span className="text-xs text-po-dim">{hostLabel}</span>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="text-po-text"
            aria-label={t('space.ui.switchSpace', 'Switch space')}
          >
            {label}
            <ChevronDownIcon aria-hidden className="size-3" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuRadioGroup value={space} onValueChange={onSpaceChange}>
            {spaces.map((entry) => (
              <DropdownMenuRadioItem key={entry.id} value={entry.id}>
                {spaceLabel(entry.id, entry.label, t)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {onCreateSpace ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={onCreateSpace}>{t('space.ui.newSpace', '+ New space')}</DropdownMenuItem>
            </>
          ) : null}
          {onRenameSpace ? (
            <DropdownMenuItem disabled={!canRenameSpace} onSelect={onRenameSpace}>
              {canRenameSpace
                ? t('space.ui.renameSpace', 'Rename space')
                : t('space.ui.renameSpaceLocked', 'Rename space (locked)')}
            </DropdownMenuItem>
          ) : null}
          {onDeleteSpace && canDeleteSpace ? (
            <DropdownMenuItem className="text-po-red" onSelect={onDeleteSpace}>
              {t('space.ui.deleteSpace', 'Delete space')}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
  const spaceActions = (
    <div className="flex flex-wrap items-center gap-2">
      <div
        role="tablist"
        aria-label={t('space.ui.viewMode', 'Space view')}
        className="inline-flex rounded-md border border-po-border bg-po-panel p-0.5 text-xs"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeViewMode === 'pages'}
          data-testid="space-view-pages-tab"
          onClick={() => setActiveViewMode('pages')}
          className={`rounded px-2.5 py-1 font-medium transition-colors ${
            activeViewMode === 'pages' ? 'bg-po-bg text-po-hi shadow-sm' : 'text-po-dim hover:text-po-hi'
          }`}
        >
          {t('space.ui.pagesTab', 'Pages')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeViewMode === 'files'}
          data-testid="space-view-files-tab"
          onClick={() => setActiveViewMode('files')}
          className={`rounded px-2.5 py-1 font-medium transition-colors ${
            activeViewMode === 'files' ? 'bg-po-bg text-po-hi shadow-sm' : 'text-po-dim hover:text-po-hi'
          }`}
        >
          {t('space.ui.filesTab', 'Files')}
        </button>
      </div>

      {activeViewMode === 'files' &&
      canWrite &&
      activeHostId !== PO_CLOUD_HOST_ID &&
      (onNewFile || onFromTemplate || onNewFolder || onUploadFiles) ? (
        <SpaceNewMenu
          triggerRef={newTriggerRef}
          onNewFile={onNewFile}
          onFromTemplate={onFromTemplate}
          onNewFolder={onNewFolder}
          onUpload={onUploadFiles ? () => uploadInputRef.current?.click() : undefined}
        />
      ) : null}

      {onOpenTrash ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('space.ui.spaceActions', 'Space actions')}
              data-testid="space-host-more"
            >
              <KebabIcon aria-hidden className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onSelect={onOpenTrash} data-testid="space-host-trash">
              {trashCount > 0
                ? t('space.ui.trashCount', 'Recently deleted ({count})', { count: trashCount })
                : t('space.ui.trash', 'Recently deleted')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
  return (
    <main className="flex h-full min-h-0 flex-col bg-po-bg text-po-text">
      <input ref={uploadInputRef} type="file" multiple className="hidden" onChange={handleUploadChange} />
      {renderPageHeader ? (
        renderPageHeader({ title: t('space.ui.title', 'Space'), navigation: spaceNavigation, actions: spaceActions })
      ) : (
        <header
          className={`${
            path ? 'hidden sm:flex' : 'flex'
          } shrink-0 flex-wrap items-center justify-between gap-2 border-b border-po-border-soft px-4 py-3`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold text-po-hi">{t('space.ui.title', 'Space')}</h1>
            {spaceNavigation}
          </div>
          {spaceActions}
        </header>
      )}

      {handoffBanner ? (
        <output className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-po-border-soft bg-po-panel px-4 py-2 text-xs">
          <span className={handoffBanner.kind === 'failed' ? 'text-po-red' : 'text-po-yellow'}>
            {handoffBanner.message}
          </span>
          <div className="flex items-center gap-2">
            {handoffBanner.sessionId && onOpenCreatedSession ? (
              <Button size="sm" variant="outline" onClick={() => onOpenCreatedSession(handoffBanner.sessionId!)}>
                {t('space.handoff.openCreated', 'Open created session')}
              </Button>
            ) : null}
            {onDismissHandoff ? (
              <Button size="sm" variant="ghost" onClick={onDismissHandoff}>
                {t('space.ui.dismiss', 'Dismiss')}
              </Button>
            ) : null}
          </div>
        </output>
      ) : null}

      {denied && !draft ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <EmptyState
            title={t('space.state.denied', "You don't have access to this space")}
            action={onRetry ? { label: t('space.ui.tryAgain', 'Try again'), onAction: onRetry } : undefined}
          />
        </div>
      ) : activeViewMode === 'pages' ? (
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <div
            className={`${
              path || isGenuinelyEmpty ? 'hidden sm:flex' : 'flex'
            } min-h-0 flex-1 flex-col border-b border-po-border-soft sm:w-64 sm:max-w-80 sm:shrink-0 sm:flex-none sm:border-r sm:border-b-0`}
          >
            <SpacePageTree
              nodes={pageTree}
              selectedPath={path}
              dirtyPaths={dirtyPaths}
              canWrite={canWrite}
              creating={creatingPage}
              filter={pageFilter}
              onFilterChange={setPageFilter}
              onSelectPage={(nextPath) => {
                if (onSelectPage) onSelectPage(nextPath);
                else {
                  const found = items.find((entry) => entry.path === nextPath);
                  if (found) onOpen(found);
                }
              }}
              onCreatePage={(parentFolder) => onCreatePage?.(parentFolder)}
              onFromTemplate={onFromTemplate}
              error={error}
              onRetry={onRetry}
            />
          </div>

          <div className={`${path || isGenuinelyEmpty ? 'flex' : 'hidden sm:flex'} min-h-0 min-w-0 flex-1 flex-col`}>
            {path && isMarkdownPagePath(path) && onDraftChange ? (
              <SpacePageEditor
                space={space}
                spaceLabel={label}
                path={path}
                draft={draft}
                mode={activeEditorMode}
                onModeChange={setActiveEditorMode}
                canWrite={canWrite}
                canDelete={canDelete}
                canMoveOut={canMoveOut}
                hasChildFolder={currentPageHasChildFolder}
                autoFocusEditor={autoFocusEditor}
                recoveryBusy={recoveryBusy}
                onBack={onClosePreview}
                onBackToSpace={onClosePreview}
                onChangeText={onDraftChange}
                onSave={() => onSaveDraft?.()}
                onReloadLatest={() => onReloadLatest?.()}
                onKeepMine={() => onKeepMine?.()}
                onSaveAsCopy={() => onSaveAsCopy?.()}
                onRecreateHere={() => onRecreateHere?.()}
                onDiscard={() => onDiscardDraft?.()}
                onRetryLoad={() => onRetryDraftLoad?.()}
                onRetryAccess={onRetryAccess ?? onRetry}
                onAddSubpage={
                  canWrite && onCreatePage ? () => onCreatePage(subpageFolderForPage(path, folders)) : undefined
                }
                onOpenInSession={onOpenInSession ? () => onOpenInSession(path) : undefined}
                onRenameItem={onRenameItem ? () => onRenameItem(path) : undefined}
                onMoveItem={onMoveItem ? () => onMoveItem(path) : undefined}
                onDownloadItem={onDownloadItem ? () => onDownloadItem(path) : undefined}
                onDeleteItem={onDeleteItem ? () => onDeleteItem(path) : undefined}
                loadImage={loadImage}
              />
            ) : path ? (
              <FilePreview
                source={label}
                path={path}
                preview={preview}
                error={previewError}
                onRetry={onPreviewRetry}
                retrying={previewRetrying}
                actions={
                  <div className="flex flex-wrap items-center gap-1.5">
                    {onClosePreview ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="gap-1 sm:hidden"
                        aria-label={t('space.ui.backToPages', 'Back to pages')}
                        onClick={onClosePreview}
                      >
                        <ArrowLeftIcon aria-hidden className="size-3.5" />
                        <span>{t('space.pages.treeLabel', 'Pages')}</span>
                      </Button>
                    ) : null}
                    {onOpenInSession ? (
                      <Button variant="outline" size="sm" onClick={() => onOpenInSession(path)}>
                        {t('space.ui.openInSession', 'Open in session')}
                      </Button>
                    ) : null}
                    <CopyReference space={space} path={path} />
                    {onDownloadItem ? (
                      <Button variant="ghost" size="sm" onClick={() => onDownloadItem(path)}>
                        {t('space.ui.download', 'Download')}
                      </Button>
                    ) : null}
                    {onClosePreview ? (
                      <Button variant="ghost" size="sm" className="hidden sm:flex" onClick={onClosePreview}>
                        {t('space.ui.close', 'Close')}
                      </Button>
                    ) : null}
                  </div>
                }
                status={
                  previewMissing ? (
                    <EmptyState
                      icon={<FileIcon />}
                      title={t('space.ui.missingTitle', 'File not found')}
                      description={t(
                        'space.ui.missingHelp',
                        'Po could not find {name}. It may have been moved or renamed.',
                        { name: path.split('/').at(-1) ?? path },
                      )}
                    />
                  ) : undefined
                }
                media={media}
                loadImage={loadImage}
                documentPath={spaceReference(space, path)}
              />
            ) : loading ? (
              <div className="flex min-h-0 flex-1 items-center justify-center">
                <LoadingState label={t('space.ui.loadingSpace', 'Loading Space...')} />
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 items-center justify-center p-6" data-testid="space-pages-empty">
                <EmptyState
                  icon={<FileIcon />}
                  title={
                    isGenuinelyEmpty
                      ? t('space.pages.emptyTitle', 'Start writing in {space}', { space: label })
                      : t('space.pages.selectTitle', 'Choose a page or create a new one')
                  }
                  description={t(
                    'space.pages.emptyDescription',
                    'Pages are stored as ordinary Markdown files addressable via @space: in eligible sessions.',
                  )}
                  action={
                    isGenuinelyEmpty && canWrite && onCreatePage
                      ? {
                          label: creatingPage
                            ? t('space.pages.creating', 'Creating page...')
                            : t('space.ui.newPage', 'New page'),
                          onAction: () => onCreatePage(undefined),
                        }
                      : undefined
                  }
                  secondaryAction={
                    isGenuinelyEmpty && canWrite && onFromTemplate
                      ? {
                          label: t('space.ui.fromTemplateEllipsis', 'From template...'),
                          onAction: onFromTemplate,
                        }
                      : undefined
                  }
                />
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          <div
            className={`${
              path ? 'hidden sm:flex' : 'flex'
            } min-h-0 flex-1 flex-col border-b border-po-border-soft sm:w-80 sm:shrink-0 sm:flex-none sm:border-r sm:border-b-0`}
          >
            <FileBrowser
              label={label}
              emptyDescription={
                path
                  ? undefined
                  : t('space.ui.emptyEligible', 'Files here are available in eligible sessions on this computer.')
              }
              items={items}
              loading={loading}
              error={error}
              onRetry={onRetry}
              now={now}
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
              onToggleFolder={(folder) =>
                setExpanded((before) => {
                  const next = new Set(before);
                  if (next.has(folder)) next.delete(folder);
                  else next.add(folder);
                  return next;
                })
              }
              openPath={path}
              onOpen={onOpen}
              renderRowActions={(item) => (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={t('space.ui.rowActions', 'Actions for {name}', { name: item.name })}
                      onClick={(event) => event.stopPropagation()}
                    >
                      {t('space.ui.moreSymbol', '...')}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    {onOpenInSession ? (
                      <DropdownMenuItem onSelect={() => onOpenInSession(item.path)}>
                        {t('space.ui.openInSession', 'Open in session')}
                      </DropdownMenuItem>
                    ) : null}
                    {canWrite && onRenameItem ? (
                      <DropdownMenuItem onSelect={() => onRenameItem(item.path)}>
                        {t('space.ui.rename', 'Rename')}
                      </DropdownMenuItem>
                    ) : null}
                    {canMoveOut && onMoveItem ? (
                      <DropdownMenuItem onSelect={() => onMoveItem(item.path)}>
                        {t('space.ui.moveTo', 'Move to...')}
                      </DropdownMenuItem>
                    ) : null}
                    {onDownloadItem ? (
                      <DropdownMenuItem onSelect={() => onDownloadItem(item.path)}>
                        {t('space.ui.download', 'Download')}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem
                      onSelect={() => void navigator.clipboard.writeText(`@${spaceReference(space, item.path)}`)}
                    >
                      {t('space.ui.copyReference', 'Copy reference')}
                    </DropdownMenuItem>
                    {canDelete && onDeleteItem ? (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem className="text-po-red" onSelect={() => onDeleteItem(item.path)}>
                          {t('space.ui.delete', 'Delete')}
                        </DropdownMenuItem>
                      </>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            />
          </div>
          {path ? (
            <FilePreview
              source={label}
              path={path}
              preview={preview}
              error={previewError}
              onRetry={onPreviewRetry}
              retrying={previewRetrying}
              actions={
                <div className="flex flex-wrap items-center gap-1.5">
                  {onClosePreview ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="gap-1 sm:hidden"
                      aria-label={t('space.ui.backToFiles', 'Back to files')}
                      data-testid="space-back-to-files"
                      onClick={onClosePreview}
                    >
                      <ArrowLeftIcon aria-hidden className="size-3.5" />
                      <span>{t('space.ui.filesTab', 'Files')}</span>
                    </Button>
                  ) : null}
                  {onOpenInSession ? (
                    <Button variant="outline" size="sm" onClick={() => onOpenInSession(path)}>
                      {t('space.ui.openInSession', 'Open in session')}
                    </Button>
                  ) : null}
                  <CopyReference space={space} path={path} />
                  {onDownloadItem ? (
                    <Button variant="ghost" size="sm" onClick={() => onDownloadItem(path)}>
                      {t('space.ui.download', 'Download')}
                    </Button>
                  ) : null}
                  {canWrite || canMoveOut || canDelete ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="sm" aria-label={t('space.ui.moreActions', 'More actions')}>
                          {t('space.ui.moreSymbol', '...')}
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-40">
                        {canWrite && onRenameItem ? (
                          <DropdownMenuItem onSelect={() => onRenameItem(path)}>
                            {t('space.ui.rename', 'Rename')}
                          </DropdownMenuItem>
                        ) : null}
                        {canMoveOut && onMoveItem ? (
                          <DropdownMenuItem onSelect={() => onMoveItem(path)}>
                            {t('space.ui.moveTo', 'Move to...')}
                          </DropdownMenuItem>
                        ) : null}
                        {canDelete && onDeleteItem ? (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem className="text-po-red" onSelect={() => onDeleteItem(path)}>
                              {t('space.ui.delete', 'Delete')}
                            </DropdownMenuItem>
                          </>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                  {onClosePreview ? (
                    <Button variant="ghost" size="sm" onClick={onClosePreview}>
                      {t('space.ui.close', 'Close')}
                    </Button>
                  ) : null}
                </div>
              }
              status={
                previewMissing ? (
                  <EmptyState
                    icon={<FileIcon />}
                    title={t('space.ui.missingTitle', 'File not found')}
                    description={t(
                      'space.ui.missingHelp',
                      'Po could not find {name}. It may have been moved or renamed.',
                      {
                        name: path.split('/').at(-1) ?? path,
                      },
                    )}
                  />
                ) : undefined
              }
              media={media}
              loadImage={loadImage}
              documentPath={spaceReference(space, path)}
            />
          ) : (
            <div className="flex min-h-0 flex-1 items-center justify-center">
              <EmptyState
                title={t('space.ui.ready', 'Ready when you need them')}
                description={t(
                  'space.ui.previewHelp',
                  'Choose a file to preview it. Files here are available in eligible sessions on this computer.',
                )}
              />
            </div>
          )}
        </div>
      )}

      {undoBanner ? (
        <output
          key={`${undoBanner.hostId}:${undoBanner.entry.entryId}`}
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-po-border-soft bg-po-deep px-4 py-2.5 text-xs"
        >
          <span>
            {undoBanner.entry.kind === 'space'
              ? t('space.undo.deletedSpace', 'Deleted "{name}" ({count} files). Moved to Recently deleted.', {
                  name: undoBanner.entry.name,
                  count: undoBanner.entry.itemCount,
                })
              : t('space.undo.deletedItem', 'Deleted "{name}". Moved to Recently deleted.', {
                  name: undoBanner.entry.name,
                })}
          </span>
          <div className="flex items-center gap-2">
            {onUndoDelete ? (
              <Button size="sm" variant="outline" disabled={undoBusy} onClick={() => onUndoDelete(undoBanner.entry)}>
                {t('space.ui.undo', 'Undo')}
              </Button>
            ) : null}
            {onDismissUndo ? (
              <Button size="sm" variant="ghost" onClick={onDismissUndo}>
                {t('space.ui.dismiss', 'Dismiss')}
              </Button>
            ) : null}
          </div>
        </output>
      ) : null}
    </main>
  );
}

function SpaceMedia({
  space,
  path,
  revision,
  transport,
  sessionId,
}: {
  space: string;
  path: string;
  revision: string;
  transport?: SpaceTransportBinding;
  sessionId?: string | null;
}) {
  const t = useT();
  const [loaded, setLoaded] = useState<{ source: string; url?: string; mimeType?: string; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const file = `${transport?.hostId ?? 'unbound'}:${space}:${path}:${revision}`;
  const source = `${file}:${attempt}`;
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    void spaceBlob(space, path, controller.signal, transport, sessionId)
      .then((blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setLoaded({ source, url, mimeType: blob.type });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setLoaded({ source, error: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      controller.abort();
      if (url !== undefined) URL.revokeObjectURL(url);
    };
  }, [space, path, source, transport, sessionId]);
  const current = loaded?.source === source ? loaded : undefined;
  const failure = current?.error ?? (loaded?.source.startsWith(`${file}:`) ? loaded.error : undefined);
  return current?.url ? (
    <MediaPreview src={current.url} path={path} />
  ) : failure ? (
    <EmptyState
      title={t('space.error.fileLoad', 'This file could not be loaded.')}
      description={failure}
      action={{
        label: current === undefined ? t('space.ui.retrying', 'Retrying...') : t('space.ui.tryAgain', 'Try again'),
        onAction: () => setAttempt((value) => value + 1),
      }}
    />
  ) : (
    <LoadingState label={t('space.ui.loadingPage', 'Loading...')} />
  );
}

/** Transient preview tab for `@space:<id>/<path>` transcript links (session-scoped when inside a session). */
export function SpaceFilePanel(
  props: Partial<WebPluginSlotProps> & { space: string; path: string; previewOnlyNotice?: string },
) {
  const { space, path, sessionId, spaceTransport, openSpaceItemInSession, previewOnlyNotice } = props;
  const t = useT();
  const [loaded, setLoaded] = useState<{ key: string; preview?: FileTextPreview; error?: string }>();
  const [spaceName, setSpaceName] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [handoffNotice, setHandoffNotice] = useState<{ kind: 'preview-only' | 'failed'; message: string } | undefined>(
    () => (previewOnlyNotice ? { kind: 'preview-only', message: previewOnlyNotice } : undefined),
  );
  const file = `${spaceTransport?.hostId ?? 'unbound'}:${sessionId ?? 'host'}:${space}:${path}`;
  const key = `${file}:${attempt}`;

  useEffect(() => {
    const controller = new AbortController();
    void fetchSpaces(controller.signal, spaceTransport)
      .then((spaces) => {
        if (!controller.signal.aborted) setSpaceName(spaces.find((entry) => entry.id === space)?.label);
      })
      .catch(() => setSpaceName(undefined));
    return () => controller.abort();
  }, [space, spaceTransport]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchSpacePreview(space, path, controller.signal, spaceTransport, sessionId)
      .then((preview) => {
        if (!controller.signal.aborted) setLoaded({ key, preview });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setLoaded({ key, error: error instanceof Error ? error.message : String(error) });
      });
    return () => controller.abort();
  }, [space, path, key, spaceTransport, sessionId]);

  const loadImage = useCallback(
    (imagePath: string) =>
      loadSpaceImage(space, path, imagePath, spaceTransport, sessionId).then((image) => ({
        ...image,
        path: spaceReference(space, image.path),
      })),
    [space, path, spaceTransport, sessionId],
  );

  const current = loaded?.key === key ? loaded : undefined;
  const failure = current?.error ?? (loaded?.key.startsWith(`${file}:`) ? loaded.error : undefined);
  const canEditHere = Boolean(sessionId && openSpaceItemInSession);

  const handleEditInSession = async () => {
    if (!sessionId || !openSpaceItemInSession) return;
    const outcome = await openSpaceItemInSession({
      hostId: spaceTransport?.hostId,
      spaceId: space,
      path,
      sessionId,
    });
    if (outcome.outcome === 'editor') {
      setHandoffNotice(undefined);
      return;
    }
    setHandoffNotice({
      kind: outcome.outcome,
      message:
        outcome.reason ??
        (outcome.outcome === 'preview-only'
          ? t('space.handoff.previewOnly', 'Opened as preview only.')
          : t('space.handoff.failed', 'Could not open this file in the session.')),
    });
  };

  const originHostId = spaceTransport?.hostId;
  const canOpenInSpace = Boolean(props.openPage && originHostId);
  const handleOpenInSpace = () => {
    if (!props.openPage || !originHostId) return;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(originHostId);
    props.openPage(isUuid ? `${originHostId}/space` : 'space', spaceReference(space, path));
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {handoffNotice ? (
        <output
          data-testid={`space-file-panel-handoff-${handoffNotice.kind}`}
          className={`border-b border-po-border-soft bg-po-panel px-4 py-2 text-xs ${
            handoffNotice.kind === 'failed' ? 'text-po-red' : 'text-po-yellow'
          }`}
        >
          {handoffNotice.message}
        </output>
      ) : null}
      <FilePreview
        source={spaceLabel(space, spaceName ?? space, t)}
        path={path}
        preview={current?.preview}
        error={failure}
        onRetry={() => setAttempt((value) => value + 1)}
        retrying={current === undefined && failure !== undefined}
        actions={
          <div className="flex items-center gap-1.5">
            {canEditHere ? (
              <Button variant="primary" size="sm" onClick={() => void handleEditInSession()}>
                {t('space.ui.editInSession', 'Edit in this session')}
              </Button>
            ) : null}
            {canOpenInSpace ? (
              <Button variant="outline" size="sm" data-testid="space-open-in-space" onClick={handleOpenInSpace}>
                {t('space.ui.openInSpace', 'Open in Space')}
              </Button>
            ) : null}
            <CopyButton text={`@${spaceReference(space, path)}`} />
          </div>
        }
        loadImage={loadImage}
        documentPath={spaceReference(space, path)}
        media={<SpaceMedia space={space} path={path} revision="tab" transport={spaceTransport} sessionId={sessionId} />}
      />
    </div>
  );
}

/** The Space page. A `space:<id>/<path>` item opens that file; another item reseeds the page. */
export function SpacePage(props: WebPluginSlotProps & { draftOwnerKey?: string | null }) {
  const hostId = props.spaceTransport?.hostId ?? 'unbound';
  const ownerScope = hostId === PO_CLOUD_HOST_ID ? `:cloud:${props.draftOwnerKey ?? 'signed-out'}` : '';
  return (
    <SpacePageBody
      {...props}
      key={`${hostId}${ownerScope}:${props.pageItemId ?? ''}`}
      initial={parseSpaceReference(props.pageItemId ?? '')}
    />
  );
}

/** Only a visible page polls, with one request at a time; a refusal stops polling until Try again. */
function SpacePageBody({
  initial,
  spaceTransport,
  pageHosts,
  renderPageHeader,
  switchHostPage,
  openSpaceItemInSession,
  openSession,
  openSettings,
  draftOwnerKey,
}: WebPluginSlotProps & { initial?: { space: string; path: string }; draftOwnerKey?: string | null }) {
  const t = useT();
  const [spaces, setSpaces] = useState<readonly SpaceSummary[]>([PERSONAL]);
  const [space, setSpace] = useState(initial?.space ?? PERSONAL.id);
  const [inventory, setInventory] = useState<{
    space: string;
    items: FileItem[];
    folders: SpaceFolder[];
    inventoryDigest?: string;
    now: number;
    loaded: boolean;
    ok: boolean;
    denied: boolean;
    error?: string;
    version?: number;
  }>(() => ({
    space: initial?.space ?? PERSONAL.id,
    items: [],
    folders: [],
    now: Date.now(),
    loaded: false,
    ok: false,
    denied: false,
  }));
  const [trashEntries, setTrashEntries] = useState<SpaceTrashEntry[]>([]);
  const [retry, setRetry] = useState(0);
  const [path, setPath] = useState(initial?.path);
  const [viewMode, setViewMode] = useState<SpaceViewMode>('pages');
  const [editorMode, setEditorMode] = useState<SpaceEditorMode>('preview');
  const [autoFocusEditor, setAutoFocusEditor] = useState(false);
  const [creatingPage, setCreatingPage] = useState(false);
  const creatingPageRef = useRef(false);
  const recoveryInFlightRef = useRef(false);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const forceFreshLoadRef = useRef(false);
  const [draftReloadTick, setDraftReloadTick] = useState(0);
  const [pendingGuard, setPendingGuard] = useState<{ action: () => void } | undefined>();
  const [dirtyDeleteTarget, setDirtyDeleteTarget] = useState<
    { kind: 'item'; path: string } | { kind: 'space' } | undefined
  >();
  const [undoBanner, setUndoBanner] = useState<SpaceUndoBanner | undefined>();
  const [undoBusy, setUndoBusy] = useState(false);
  const [handoffBanner, setHandoffBanner] = useState<SpaceHandoffBanner | undefined>();

  // Dialog states
  const [spaceDialog, setSpaceDialog] = useState<'create' | 'rename' | undefined>();
  const [deleteSpaceOpen, setDeleteSpaceOpen] = useState(false);
  const [templateSpace, setTemplateSpace] = useState<string>();
  const newTriggerRef = useRef<HTMLButtonElement>(null);
  const [createItemKind, setCreateItemKind] = useState<'file' | 'folder' | undefined>();
  const [renameTarget, setRenameTarget] = useState<string | undefined>();
  const [moveTarget, setMoveTarget] = useState<string | undefined>();
  const [deleteTarget, setDeleteTarget] = useState<string | undefined>();
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashCollision, setTrashCollision] = useState<SpaceTrashEntry | undefined>();
  const [pickerTarget, setPickerTarget] = useState<string | undefined>();
  const [pickerSessions, setPickerSessions] = useState<SpacePickerSession[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState<string | undefined>();
  const [pickerBusy, setPickerBusy] = useState(false);
  const [pickerAttempt, setPickerAttempt] = useState(0);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | undefined>();

  const generationRef = useRef(0);
  const refreshNow = useCallback(() => {
    generationRef.current += 1;
    setRetry((value) => value + 1);
  }, []);

  const hostId = spaceTransport?.hostId ?? 'local';
  const current = inventory.space === space ? inventory : undefined;
  const denied = current?.denied ?? false;
  const items = useMemo(() => current?.items ?? [], [current?.items]);
  const folders = useMemo(() => current?.folders ?? [], [current?.folders]);
  const item = items.find((entry) => entry.path === path);
  const revision = item ? spaceRevisionKey(item.modifiedAt, item.size) : current?.ok ? 'missing' : 'initial';
  const [loaded, setLoaded] = useState<{ key: string; preview?: FileTextPreview; error?: string }>();
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const file = `${spaceTransport?.hostId ?? 'unbound'}:${space}:${path}:${revision}`;
  const key = `${file}:${previewAttempt}`;

  const draftState = useStore(spacePageDraftStore);
  const currentDraft = path ? getSpaceDraft(draftState, hostId, space, path) : undefined;
  const currentDraftKey = path ? spaceDraftKey(hostId, space, path) : undefined;
  const dirtyPaths = useMemo(() => {
    const set = new Set<string>();
    for (const entry of Object.values(draftState.entries)) {
      if (entry.hostId === hostId && entry.spaceId === space && isSpaceDraftDirty(entry)) {
        set.add(entry.path);
      }
    }
    return set;
  }, [draftState, hostId, space]);
  const anyDirty = hasAnyDirtySpaceDraft(draftState);

  useEffect(() => {
    if (!anyDirty || typeof window === 'undefined') return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [anyDirty]);

  const handleInventoryDenied = useEffectEvent(() => {
    const activeEntry = currentDraftKey ? spacePageDraftStore.state.entries[currentDraftKey] : undefined;
    if (currentDraftKey && isSpaceDraftDirty(activeEntry)) {
      markDraftAccessState(spacePageDraftStore, currentDraftKey, 'denied');
    } else if (!hasAnyDirtySpaceDraft(spacePageDraftStore.state)) {
      setPath(undefined);
    }
  });

  useEffect(() => {
    const controller = new AbortController();
    const gen = ++generationRef.current;
    let pending = false;
    const stop = () => {
      controller.abort();
      clearInterval(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    };
    const refresh = async () => {
      if (
        (typeof document !== 'undefined' && document.visibilityState === 'hidden') ||
        pending ||
        controller.signal.aborted
      )
        return;
      pending = true;
      try {
        const [nextSpaces, listing, nextTrash] = await Promise.all([
          fetchSpaces(controller.signal, spaceTransport),
          fetchSpaceFiles(space, controller.signal, spaceTransport),
          fetchSpaceTrash(controller.signal, spaceTransport).catch(() => []),
        ]);
        if (controller.signal.aborted || gen !== generationRef.current) return;
        setSpaces(nextSpaces);
        setTrashEntries(nextTrash);
        setInventory((before) => ({
          space,
          items: listing.items,
          folders: listing.folders ?? [],
          inventoryDigest: listing.inventoryDigest,
          now: Date.now(),
          loaded: true,
          ok: listing.error === undefined,
          denied: false,
          error: listing.error,
          version: (before.version ?? 0) + 1,
        }));
      } catch (error) {
        if (controller.signal.aborted || gen !== generationRef.current) return;
        const isDenied = error instanceof SpaceDenied;
        if (isDenied) {
          stop();
          setTrashEntries([]);
          setTrashOpen(false);
          setSpaceDialog(undefined);
          setDeleteSpaceOpen(false);
          handleInventoryDenied();
        }
        setInventory((before) => ({
          space,
          items: isDenied ? [] : before.space === space ? before.items : [],
          folders: isDenied ? [] : before.space === space ? before.folders : [],
          inventoryDigest: isDenied ? undefined : before.space === space ? before.inventoryDigest : undefined,
          now: Date.now(),
          loaded: true,
          ok: false,
          denied: isDenied,
          error: isDenied ? undefined : error instanceof Error ? error.message : String(error),
        }));
      } finally {
        pending = false;
      }
    };
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') void refresh();
    };
    const timer = setInterval(() => void refresh(), SPACE_REFRESH_MS);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
    void refresh();
    return stop;
  }, [space, retry, spaceTransport]);

  const itemRevision = item ? spaceRevisionKey(item.modifiedAt, item.size) : undefined;
  const itemRevisionRef = useRef(itemRevision);
  useEffect(() => {
    itemRevisionRef.current = itemRevision;
  }, [itemRevision]);

  // Sync Po Cloud draft owner when hostId is PO_CLOUD_HOST_ID (local drafts stay untouched).
  useEffect(() => {
    if (hostId !== PO_CLOUD_HOST_ID) return;
    syncDraftOwner(spacePageDraftStore, draftOwnerKey ?? null, PO_CLOUD_HOST_ID);
  }, [hostId, draftOwnerKey]);

  // Load full exact-byte UTF-8 text + SHA-256 for Markdown pages in Pages view.
  const isSelectedMarkdown = Boolean(path && isMarkdownPagePath(path));
  useEffect(() => {
    if (!path || !isSelectedMarkdown || denied) return;
    const forceFresh = forceFreshLoadRef.current;
    forceFreshLoadRef.current = false;
    const preExisting = getSpaceDraft(spacePageDraftStore.state, hostId, space, path);
    if (
      !forceFresh &&
      draftReloadTick === 0 &&
      preExisting &&
      preExisting.status === 'clean' &&
      preExisting.baseSha256 &&
      preExisting.lastWrittenRevision !== undefined
    ) {
      return;
    }
    const capturedOwnerKey = hostId === PO_CLOUD_HOST_ID ? (draftOwnerKey ?? null) : null;
    const {
      key: draftKey,
      generation,
      hasUnsavedDraft,
    } = beginDraftLoad(spacePageDraftStore, {
      hostId,
      spaceId: space,
      path,
      revision: itemRevisionRef.current,
      ownerKey: capturedOwnerKey,
      forceFresh,
    });
    const existing = spacePageDraftStore.state.entries[draftKey];
    if (!forceFresh && hasUnsavedDraft && existing?.baseSha256) return;
    const controller = new AbortController();
    void readSpaceText(space, path, controller.signal, spaceTransport)
      .then((doc) => {
        if (controller.signal.aborted) return;
        if (!isDraftOwnerCurrent(spacePageDraftStore, hostId, PO_CLOUD_HOST_ID, capturedOwnerKey)) return;
        completeDraftLoad(spacePageDraftStore, draftKey, generation, {
          text: doc.text,
          baseSha256: doc.baseSha256,
          revision: itemRevisionRef.current,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (!isDraftOwnerCurrent(spacePageDraftStore, hostId, PO_CLOUD_HOST_ID, capturedOwnerKey)) return;
        const apiErr = error instanceof SpaceApiError ? error : undefined;
        failDraftLoad(spacePageDraftStore, draftKey, generation, {
          status: apiErr?.status,
          code: apiErr?.code,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    return () => controller.abort();
  }, [hostId, space, path, isSelectedMarkdown, denied, spaceTransport, draftReloadTick, draftOwnerKey]);

  // Reconcile 3-second poll listing revisions against the active Markdown draft only on fresh listings.
  const reconciledRef = useRef<{ scope: string; version: number }>({ scope: '', version: 0 });
  useEffect(() => {
    const scopeKey = `${hostId}\0${space}\0${path ?? ''}`;
    const version = current?.version ?? 0;
    if (reconciledRef.current.scope !== scopeKey) {
      reconciledRef.current = { scope: scopeKey, version };
      return;
    }
    if (!path || !isSelectedMarkdown || !current?.ok || !currentDraftKey) return;
    if (version === 0 || version === reconciledRef.current.version) return;
    reconciledRef.current = { scope: scopeKey, version };
    const action = reconcileListingRevision(spacePageDraftStore, currentDraftKey, itemRevision);
    if (action === 'reload') {
      queueMicrotask(() => setDraftReloadTick((v) => v + 1));
    }
  }, [hostId, space, path, isSelectedMarkdown, current?.ok, current?.version, currentDraftKey, itemRevision]);

  useEffect(() => {
    if (!path || denied || (viewMode === 'pages' && isSelectedMarkdown)) return;
    const controller = new AbortController();
    void fetchSpacePreview(space, path, controller.signal, spaceTransport)
      .then((preview) => {
        if (!controller.signal.aborted) setLoaded({ key, preview });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setLoaded({ key, error: error instanceof Error ? error.message : String(error) });
      });
    return () => controller.abort();
  }, [space, path, key, denied, spaceTransport, viewMode, isSelectedMarkdown]);

  useEffect(() => {
    if (!pickerTarget) return;
    const controller = new AbortController();
    void querySpacePickerSessions(space, pickerTarget, controller.signal, spaceTransport)
      .then((rows) => {
        if (!controller.signal.aborted) {
          setPickerSessions(rows);
          setPickerLoading(false);
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setPickerError(error instanceof Error ? error.message : String(error));
          setPickerLoading(false);
        }
      });
    return () => controller.abort();
  }, [pickerTarget, space, spaceTransport, pickerAttempt]);

  const loadImage = useCallback(
    (imagePath: string) =>
      loadSpaceImage(space, path ?? '', imagePath, spaceTransport).then((image) => ({
        ...image,
        path: spaceReference(space, image.path),
      })),
    [space, path, spaceTransport],
  );

  const currentSpace = spaces.find((entry) => entry.id === space);
  const currentSpaceLabel = spaceLabel(space, currentSpace?.label ?? space, t);
  const disambiguatedHosts = useMemo(
    () =>
      pageHosts
        ? disambiguateHostLabels(pageHosts.map((h) => ({ hostId: h.id, label: h.label })))
        : new Map<string, string>(),
    [pageHosts],
  );
  const hostLabel =
    (spaceTransport?.hostId ? disambiguatedHosts.get(spaceTransport.hostId) : undefined) ??
    spaceTransport?.hostLabel ??
    t('space.ui.thisComputer', 'This computer');
  const currentPreview = loaded?.key === key ? loaded : undefined;
  const previewFailure = currentPreview?.error ?? (loaded?.key.startsWith(`${file}:`) ? loaded.error : undefined);

  const runMutation = async (fn: () => Promise<void>) => {
    setDialogBusy(true);
    setDialogError(undefined);
    try {
      await fn();
      refreshNow();
    } catch (error) {
      setDialogError(error instanceof Error ? error.message : String(error));
    } finally {
      setDialogBusy(false);
    }
  };

  const handleUpload = (files: FileList) => {
    void (async () => {
      const controller = new AbortController();
      for (const fileObj of Array.from(files)) {
        const bytes = new Uint8Array(await fileObj.arrayBuffer());
        await writeSpaceFile(space, fileObj.name, bytes, { createOnly: true }, controller.signal, spaceTransport).catch(
          (err: unknown) => {
            setHandoffBanner({
              kind: 'failed',
              message: err instanceof Error ? err.message : String(err),
            });
          },
        );
      }
      refreshNow();
    })();
  };

  const handleDownload = (filePath: string) => {
    void spaceBlob(space, filePath, new AbortController().signal, spaceTransport).then((blob) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filePath.split('/').at(-1) ?? filePath;
      a.click();
      URL.revokeObjectURL(url);
    });
  };

  const handleHandoffOutcome = (outcome: SpaceHandoffOutcome) => {
    if (outcome.outcome === 'editor') {
      setHandoffBanner(undefined);
      return;
    }
    setHandoffBanner({
      kind: outcome.outcome,
      message:
        outcome.reason ??
        (outcome.outcome === 'preview-only'
          ? t('space.handoff.previewOnly', 'Opened as preview only.')
          : t('space.handoff.failed', 'Could not open this file in the session.')),
      sessionId: outcome.sessionId,
    });
  };

  const handleSaveDraft = useCallback(async (): Promise<boolean> => {
    if (!path || !currentDraftKey) return false;
    const capturedOwnerKey = hostId === PO_CLOUD_HOST_ID ? (draftOwnerKey ?? null) : null;
    const started = beginDraftSave(spacePageDraftStore, currentDraftKey);
    if (!started.ok) return false;
    try {
      const result = await writeSpaceFile(
        space,
        path,
        started.text,
        { expectedSha256: started.baseSha256 },
        new AbortController().signal,
        spaceTransport,
      );
      if (!isDraftOwnerCurrent(spacePageDraftStore, hostId, PO_CLOUD_HOST_ID, capturedOwnerKey)) return false;
      const nextSha = await sha256Hex(new TextEncoder().encode(started.text));
      const nextRev = spaceRevisionKey(result.modifiedAt, result.size);
      const { hasNewerEdits } = completeDraftSave(
        spacePageDraftStore,
        currentDraftKey,
        started.generation,
        started.submittedVersion,
        { savedText: started.text, sha256: nextSha, revision: nextRev },
      );
      refreshNow();
      return !hasNewerEdits;
    } catch (error) {
      if (!isDraftOwnerCurrent(spacePageDraftStore, hostId, PO_CLOUD_HOST_ID, capturedOwnerKey)) return false;
      const apiErr = error instanceof SpaceApiError ? error : undefined;
      failDraftSave(spacePageDraftStore, currentDraftKey, started.generation, {
        status: apiErr?.status,
        code: apiErr?.code,
        message: error instanceof Error ? error.message : String(error),
      });
      if (isReadOnlyError(error)) {
        refreshNow();
      } else if (error instanceof SpaceDenied) {
        setTrashEntries([]);
        setTrashOpen(false);
        setSpaceDialog(undefined);
        setDeleteSpaceOpen(false);
        setInventory((before) => ({
          ...before,
          items: [],
          folders: [],
          inventoryDigest: undefined,
          ok: false,
          denied: true,
          error: undefined,
        }));
      }
      return false;
    }
  }, [path, currentDraftKey, space, spaceTransport, hostId, draftOwnerKey, refreshNow]);

  const guardNavigation = useCallback(
    (action: () => void) => {
      if (isSpaceDraftDirty(currentDraft)) {
        setPendingGuard({ action });
      } else {
        action();
      }
    },
    [currentDraft],
  );

  const handleCreatePage = useCallback(
    async (parentFolder?: string) => {
      if (creatingPageRef.current) return;
      creatingPageRef.current = true;
      setCreatingPage(true);
      try {
        const existingFiles = items.map((entry) => entry.path);
        const existingFolders = folders.map((entry) => entry.path);
        const tried = new Set<string>();

        for (let attempt = 0; attempt < 20; attempt++) {
          const candidate = nextUntitledPath([...existingFiles, ...tried], existingFolders, parentFolder);
          tried.add(candidate);
          const initialText = `# ${pageTitleFromPath(candidate)}\n\n`;
          try {
            const result = await writeSpaceFile(
              space,
              candidate,
              initialText,
              { createOnly: true },
              new AbortController().signal,
              spaceTransport,
            );
            const sha = await sha256Hex(new TextEncoder().encode(initialText));
            seedCreatedDraft(spacePageDraftStore, {
              hostId,
              spaceId: space,
              path: candidate,
              text: initialText,
              baseSha256: sha,
              revision: spaceRevisionKey(result.modifiedAt, result.size),
            });
            setEditorMode('edit');
            setAutoFocusEditor(true);
            setPath(candidate);
            refreshNow();
            return;
          } catch (error) {
            const apiErr = error instanceof SpaceApiError ? error : undefined;
            if (apiErr?.code === 'exists' || apiErr?.status === 409) {
              continue;
            }
            setHandoffBanner({
              kind: 'failed',
              message: error instanceof Error ? error.message : t('space.error.fileWrite', 'File could not be saved.'),
            });
            return;
          }
        }
        setHandoffBanner({
          kind: 'failed',
          message: t(
            'space.pages.createExhaustedInFiles',
            'Could not find an unused page name. Try creating from Files.',
          ),
        });
      } finally {
        creatingPageRef.current = false;
        setCreatingPage(false);
      }
    },
    [items, folders, space, spaceTransport, hostId, refreshNow, t],
  );

  const handleReloadLatest = useCallback(async () => {
    if (!path || !currentDraftKey || recoveryInFlightRef.current) return;
    const before = spacePageDraftStore.state.entries[currentDraftKey];
    if (!before) return;
    const capturedGen = before.activationGeneration;
    const capturedVersion = before.draftVersion;
    const capturedOwnerKey = hostId === PO_CLOUD_HOST_ID ? (draftOwnerKey ?? null) : null;
    recoveryInFlightRef.current = true;
    setRecoveryBusy(true);
    try {
      const doc = await readSpaceText(space, path, new AbortController().signal, spaceTransport);
      if (!isDraftOwnerCurrent(spacePageDraftStore, hostId, PO_CLOUD_HOST_ID, capturedOwnerKey)) return;
      const latestEntry = spacePageDraftStore.state.entries[currentDraftKey];
      if (
        !latestEntry ||
        latestEntry.activationGeneration !== capturedGen ||
        latestEntry.draftVersion !== capturedVersion
      ) {
        return;
      }
      reloadDraftFromRemote(spacePageDraftStore, currentDraftKey, {
        text: doc.text,
        baseSha256: doc.baseSha256,
        revision: item ? spaceRevisionKey(item.modifiedAt, item.size) : undefined,
      });
    } catch {
      setHandoffBanner({
        kind: 'failed',
        message: t('space.error.fileRead', 'This file could not be read.'),
      });
    } finally {
      recoveryInFlightRef.current = false;
      setRecoveryBusy(false);
    }
  }, [path, currentDraftKey, space, spaceTransport, item, hostId, draftOwnerKey, t]);

  const handleKeepMine = useCallback(async () => {
    if (!path || !currentDraftKey || recoveryInFlightRef.current) return;
    const before = spacePageDraftStore.state.entries[currentDraftKey];
    if (!before) return;
    const capturedGen = before.activationGeneration;
    const capturedVersion = before.draftVersion;
    const capturedOwnerKey = hostId === PO_CLOUD_HOST_ID ? (draftOwnerKey ?? null) : null;
    recoveryInFlightRef.current = true;
    setRecoveryBusy(true);
    try {
      const latest = await readSpaceText(space, path, new AbortController().signal, spaceTransport);
      if (!isDraftOwnerCurrent(spacePageDraftStore, hostId, PO_CLOUD_HOST_ID, capturedOwnerKey)) return;
      const latestEntry = spacePageDraftStore.state.entries[currentDraftKey];
      if (
        !latestEntry ||
        latestEntry.activationGeneration !== capturedGen ||
        latestEntry.draftVersion !== capturedVersion
      ) {
        return;
      }
      rebaseDraftForKeepMine(spacePageDraftStore, currentDraftKey, {
        baseSha256: latest.baseSha256,
        revision: item ? spaceRevisionKey(item.modifiedAt, item.size) : undefined,
      });
      await handleSaveDraft();
    } catch {
      setHandoffBanner({
        kind: 'failed',
        message: t('space.error.fileWrite', 'File could not be saved.'),
      });
    } finally {
      recoveryInFlightRef.current = false;
      setRecoveryBusy(false);
    }
  }, [path, currentDraftKey, space, spaceTransport, item, handleSaveDraft, hostId, draftOwnerKey, t]);

  const handleSaveAsCopy = useCallback(async (): Promise<boolean> => {
    if (!path || !currentDraft || recoveryInFlightRef.current) return false;
    const capturedGen = currentDraft.activationGeneration;
    const capturedVersion = currentDraft.draftVersion;
    const capturedText = currentDraft.text;
    const capturedOwnerKey = hostId === PO_CLOUD_HOST_ID ? (draftOwnerKey ?? null) : null;
    recoveryInFlightRef.current = true;
    setRecoveryBusy(true);
    try {
      const existingFiles = items.map((entry) => entry.path);
      const existingFolders = folders.map((entry) => entry.path);
      const tried = new Set<string>();
      for (let attempt = 0; attempt < 20; attempt++) {
        const copyPath = nextCopyPath(path, [...existingFiles, ...tried], existingFolders);
        tried.add(copyPath);
        try {
          const result = await writeSpaceFile(
            space,
            copyPath,
            capturedText,
            { createOnly: true },
            new AbortController().signal,
            spaceTransport,
          );
          if (!isDraftOwnerCurrent(spacePageDraftStore, hostId, PO_CLOUD_HOST_ID, capturedOwnerKey)) return false;
          const sha = await sha256Hex(new TextEncoder().encode(capturedText));
          seedCreatedDraft(spacePageDraftStore, {
            hostId,
            spaceId: space,
            path: copyPath,
            text: capturedText,
            baseSha256: sha,
            revision: spaceRevisionKey(result.modifiedAt, result.size),
            ownerKey: capturedOwnerKey,
          });
          const latestEntry = currentDraftKey ? spacePageDraftStore.state.entries[currentDraftKey] : undefined;
          if (
            currentDraftKey &&
            latestEntry &&
            latestEntry.activationGeneration === capturedGen &&
            latestEntry.draftVersion === capturedVersion
          ) {
            discardDraft(spacePageDraftStore, currentDraftKey);
          }
          setEditorMode('edit');
          setPath(copyPath);
          refreshNow();
          return true;
        } catch (error) {
          const apiErr = error instanceof SpaceApiError ? error : undefined;
          if (apiErr?.code === 'exists' || apiErr?.status === 409) continue;
          setHandoffBanner({
            kind: 'failed',
            message: t('space.error.fileWrite', 'File could not be saved.'),
          });
          return false;
        }
      }
      setHandoffBanner({
        kind: 'failed',
        message: t('space.pages.copyExhaustedInFiles', 'Could not find an unused copy name. Try saving from Files.'),
      });
      return false;
    } finally {
      recoveryInFlightRef.current = false;
      setRecoveryBusy(false);
    }
  }, [
    path,
    currentDraft,
    items,
    folders,
    space,
    spaceTransport,
    hostId,
    draftOwnerKey,
    currentDraftKey,
    refreshNow,
    t,
  ]);

  const handleRecreateHere = useCallback(async (): Promise<boolean> => {
    if (!path || !currentDraft || recoveryInFlightRef.current) return false;
    const capturedGen = currentDraft.activationGeneration;
    const capturedVersion = currentDraft.draftVersion;
    const capturedText = currentDraft.text;
    const capturedOwnerKey = hostId === PO_CLOUD_HOST_ID ? (draftOwnerKey ?? null) : null;
    recoveryInFlightRef.current = true;
    setRecoveryBusy(true);
    try {
      const result = await writeSpaceFile(
        space,
        path,
        capturedText,
        { createOnly: true },
        new AbortController().signal,
        spaceTransport,
      );
      if (!isDraftOwnerCurrent(spacePageDraftStore, hostId, PO_CLOUD_HOST_ID, capturedOwnerKey)) return false;
      const latestEntry = currentDraftKey ? spacePageDraftStore.state.entries[currentDraftKey] : undefined;
      if (
        latestEntry &&
        (latestEntry.activationGeneration !== capturedGen || latestEntry.draftVersion !== capturedVersion)
      ) {
        return false;
      }
      const sha = await sha256Hex(new TextEncoder().encode(capturedText));
      seedCreatedDraft(spacePageDraftStore, {
        hostId,
        spaceId: space,
        path,
        text: capturedText,
        baseSha256: sha,
        revision: spaceRevisionKey(result.modifiedAt, result.size),
        ownerKey: capturedOwnerKey,
      });
      refreshNow();
      return true;
    } catch {
      setHandoffBanner({
        kind: 'failed',
        message: t('space.error.fileWrite', 'File could not be saved.'),
      });
      return false;
    } finally {
      recoveryInFlightRef.current = false;
      setRecoveryBusy(false);
    }
  }, [path, currentDraft, space, spaceTransport, hostId, draftOwnerKey, currentDraftKey, refreshNow, t]);

  const handleRetryAccess = useCallback(() => {
    forceFreshLoadRef.current = true;
    refreshNow();
    setDraftReloadTick((v) => v + 1);
  }, [refreshNow]);

  return (
    <>
      <SpaceView
        spaces={spaces}
        space={space}
        onSpaceChange={(next) =>
          guardNavigation(() => {
            setTemplateSpace(undefined);
            setSpace(next);
            setPath(undefined);
          })
        }
        hostLabel={hostLabel}
        renderPageHeader={renderPageHeader}
        pageHosts={pageHosts}
        activeHostId={spaceTransport?.hostId}
        onSwitchHost={switchHostPage ? (targetHost) => guardNavigation(() => switchHostPage(targetHost)) : undefined}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        items={items}
        folders={folders}
        loading={!(current?.loaded ?? false)}
        error={current?.error}
        denied={denied}
        now={current?.now ?? 0}
        onRetry={refreshNow}
        onOpen={(selected) =>
          guardNavigation(() => {
            setAutoFocusEditor(false);
            setEditorMode('preview');
            setPath(selected.path);
          })
        }
        onSelectPage={(nextPath) =>
          guardNavigation(() => {
            setAutoFocusEditor(false);
            setEditorMode('preview');
            setPath(nextPath);
          })
        }
        onClosePreview={() => guardNavigation(() => setPath(undefined))}
        path={path}
        preview={currentPreview?.preview}
        previewError={previewFailure}
        previewMissing={Boolean(path && current?.ok && !item)}
        onPreviewRetry={() => setPreviewAttempt((value) => value + 1)}
        previewRetrying={currentPreview === undefined && previewFailure !== undefined}
        media={
          path ? <SpaceMedia space={space} path={path} revision={revision} transport={spaceTransport} /> : undefined
        }
        loadImage={loadImage}
        trashCount={trashEntries.length}
        onOpenTrash={() => {
          setTrashCollision(undefined);
          setDialogError(undefined);
          setTrashOpen(true);
        }}
        onCreateSpace={
          spaceTransport?.hostId === PO_CLOUD_HOST_ID
            ? undefined
            : () => {
                setDialogError(undefined);
                setSpaceDialog('create');
              }
        }
        onRenameSpace={() => {
          setDialogError(undefined);
          setSpaceDialog('rename');
        }}
        onDeleteSpace={() => {
          setDialogError(undefined);
          if (dirtyPaths.size > 0) {
            setDirtyDeleteTarget({ kind: 'space' });
          } else {
            setDeleteSpaceOpen(true);
          }
        }}
        onCreatePage={(parentFolder) => guardNavigation(() => void handleCreatePage(parentFolder))}
        creatingPage={creatingPage}
        onNewFile={() => {
          setDialogError(undefined);
          setCreateItemKind('file');
        }}
        newTriggerRef={newTriggerRef}
        onFromTemplate={
          spaceTransport && currentSpace?.capabilities?.writeFiles ? () => setTemplateSpace(space) : undefined
        }
        onNewFolder={() => {
          setDialogError(undefined);
          setCreateItemKind('folder');
        }}
        onUploadFiles={handleUpload}
        onOpenInSession={
          openSpaceItemInSession
            ? (targetPath) =>
                guardNavigation(() => {
                  setPickerLoading(true);
                  setPickerError(undefined);
                  setPickerSessions([]);
                  setPickerTarget(targetPath);
                })
            : undefined
        }
        onRenameItem={(targetPath) => {
          const openRename = () => {
            setDialogError(undefined);
            setRenameTarget(targetPath);
          };
          if (targetPath === path && isSpaceDraftDirty(currentDraft)) {
            guardNavigation(openRename);
          } else {
            openRename();
          }
        }}
        onMoveItem={(targetPath) => {
          const openMove = () => {
            setDialogError(undefined);
            setMoveTarget(targetPath);
          };
          if (targetPath === path && isSpaceDraftDirty(currentDraft)) {
            guardNavigation(openMove);
          } else {
            openMove();
          }
        }}
        onDownloadItem={handleDownload}
        onDeleteItem={(targetPath) => {
          setDialogError(undefined);
          if (targetPath === path && isSpaceDraftDirty(currentDraft)) {
            setDirtyDeleteTarget({ kind: 'item', path: targetPath });
          } else {
            setDeleteTarget(targetPath);
          }
        }}
        draft={currentDraft}
        dirtyPaths={dirtyPaths}
        editorMode={editorMode}
        onEditorModeChange={setEditorMode}
        autoFocusEditor={autoFocusEditor}
        recoveryBusy={recoveryBusy}
        onDraftChange={(nextText) => {
          if (currentDraftKey) editDraftText(spacePageDraftStore, currentDraftKey, nextText);
        }}
        onSaveDraft={() => void handleSaveDraft()}
        onReloadLatest={() => void handleReloadLatest()}
        onKeepMine={() => void handleKeepMine()}
        onSaveAsCopy={() => void handleSaveAsCopy()}
        onRecreateHere={() => void handleRecreateHere()}
        onDiscardDraft={() => {
          const wasConflict = currentDraft?.status === 'conflict';
          const wasMissing = currentDraft?.status === 'missing';
          if (currentDraftKey) discardDraft(spacePageDraftStore, currentDraftKey);
          if (wasConflict) {
            forceFreshLoadRef.current = true;
            setDraftReloadTick((v) => v + 1);
          } else if (wasMissing) {
            setPath(undefined);
          }
        }}
        onRetryDraftLoad={() => setDraftReloadTick((v) => v + 1)}
        onRetryAccess={handleRetryAccess}
        undoBanner={undoBanner}
        undoBusy={undoBusy}
        onUndoDelete={(entry) => {
          setUndoBusy(true);
          void restoreSpaceTrash(entry.entryId, undefined, new AbortController().signal, spaceTransport)
            .then((restored) => {
              setUndoBanner(undefined);
              if (restored.restoredKind === 'space') setSpace(restored.spaceId);
              refreshNow();
            })
            .catch((error: unknown) => {
              setTrashCollision(entry);
              setDialogError(error instanceof Error ? error.message : String(error));
              setTrashOpen(true);
            })
            .finally(() => setUndoBusy(false));
        }}
        onDismissUndo={() => setUndoBanner(undefined)}
        handoffBanner={handoffBanner}
        onOpenCreatedSession={(createdId) => openSession?.(createdId)}
        onDismissHandoff={() => setHandoffBanner(undefined)}
      />

      <SpaceNameDialog
        open={spaceDialog !== undefined}
        mode={spaceDialog ?? 'create'}
        initialValue={spaceDialog === 'rename' ? (currentSpace?.label ?? '') : ''}
        busy={dialogBusy}
        error={dialogError}
        onClose={() => setSpaceDialog(undefined)}
        onSubmit={(nextLabel) =>
          void runMutation(async () => {
            const controller = new AbortController();
            if (spaceDialog === 'create') {
              const created = await createCustomSpace(nextLabel, controller.signal, spaceTransport);
              setSpace(created.id);
              setPath(undefined);
            } else {
              await renameCustomSpace(space, nextLabel, controller.signal, spaceTransport);
            }
            setSpaceDialog(undefined);
          })
        }
      />

      <SpaceDeleteDialog
        open={deleteSpaceOpen}
        title={t('space.dialog.deleteSpaceTitle', 'Delete "{name}"?', { name: currentSpaceLabel })}
        description={t(
          'space.dialog.deleteSpaceHelp',
          'Moves this custom space and its files to Recently deleted. You can undo or restore it with its original @space: id.',
        )}
        confirmLabel={t('space.ui.deleteSpace', 'Delete space')}
        busy={dialogBusy}
        error={dialogError}
        onClose={() => setDeleteSpaceOpen(false)}
        onConfirm={() =>
          void runMutation(async () => {
            const entry = await deleteCustomSpace(
              space,
              current?.inventoryDigest,
              new AbortController().signal,
              spaceTransport,
            );
            setDeleteSpaceOpen(false);
            setPath(undefined);
            setSpace(PERSONAL.id);
            setUndoBanner({ hostId: spaceTransport?.hostId ?? 'local', entry });
          })
        }
      />

      {spaceTransport && templateSpace === space ? (
        <SpaceTemplateDialog
          key={space}
          space={space}
          spaceLabel={currentSpaceLabel}
          hostLabel={hostLabel}
          transport={spaceTransport}
          restoreFocus={() => newTriggerRef.current?.focus()}
          onClose={() => setTemplateSpace(undefined)}
          onOpenSettings={
            openSettings
              ? () => {
                  setTemplateSpace(undefined);
                  openSettings('scaffolds');
                }
              : undefined
          }
          onOpen={(createdPath) => {
            setTemplateSpace(undefined);
            setEditorMode('preview');
            setPath(createdPath);
            refreshNow();
          }}
        />
      ) : null}

      <SpaceCreateItemDialog
        open={createItemKind !== undefined}
        kind={createItemKind ?? 'file'}
        spaceLabel={currentSpaceLabel}
        busy={dialogBusy}
        error={dialogError}
        onClose={() => setCreateItemKind(undefined)}
        onSubmit={(targetPath, content) =>
          void runMutation(async () => {
            const controller = new AbortController();
            if (createItemKind === 'folder') {
              await createSpaceFolder(space, targetPath, controller.signal, spaceTransport);
            } else {
              await writeSpaceFile(
                space,
                targetPath,
                content ?? '',
                { createOnly: true },
                controller.signal,
                spaceTransport,
              );
              setPath(targetPath);
            }
            setCreateItemKind(undefined);
          })
        }
      />

      <SpaceRenameItemDialog
        open={renameTarget !== undefined}
        fromPath={renameTarget ?? ''}
        mode={viewMode === 'pages' && renameTarget && isMarkdownPagePath(renameTarget) ? 'pageTitle' : 'file'}
        busy={dialogBusy}
        error={dialogError}
        onClose={() => setRenameTarget(undefined)}
        onSubmit={(toPath) =>
          void runMutation(async () => {
            if (!renameTarget) return;
            await renameSpaceEntry(space, renameTarget, toPath, new AbortController().signal, spaceTransport);
            clearDraft(spacePageDraftStore, spaceDraftKey(hostId, space, renameTarget));
            if (path === renameTarget) setPath(toPath);
            setRenameTarget(undefined);
          })
        }
      />

      <SpaceMoveItemDialog
        open={moveTarget !== undefined}
        fromSpaceId={space}
        fromPath={moveTarget ?? ''}
        spaces={spaces}
        busy={dialogBusy}
        error={dialogError}
        onClose={() => setMoveTarget(undefined)}
        onSubmit={(toSpaceId) =>
          void runMutation(async () => {
            if (!moveTarget) return;
            const moved = await moveSpaceEntry(
              space,
              moveTarget,
              toSpaceId,
              undefined,
              new AbortController().signal,
              spaceTransport,
            );
            if (path === moveTarget) setPath(undefined);
            if (moved.partial) setHandoffBanner({ kind: 'preview-only', message: moved.partial });
            setMoveTarget(undefined);
          })
        }
      />

      <SpaceDeleteDialog
        open={deleteTarget !== undefined}
        title={t('space.dialog.deleteItemTitle', 'Delete "{name}"?', {
          name: deleteTarget?.split('/').at(-1) ?? deleteTarget ?? '',
        })}
        description={
          deleteTarget &&
          isMarkdownPagePath(deleteTarget) &&
          folders.some(
            (folder) =>
              folder.path.normalize('NFC').toLowerCase() ===
              subpageFolderForPage(deleteTarget, folders).normalize('NFC').toLowerCase(),
          )
            ? t(
                'space.dialog.deleteParentPageHelp',
                'Moves only "{file}" to Recently deleted. Subpages in "{folder}/" stay intact.',
                {
                  file: deleteTarget.split('/').at(-1) ?? deleteTarget,
                  folder: subpageFolderForPage(deleteTarget, folders),
                },
              )
            : t('space.dialog.deleteItemHelp', 'Moves this item to Recently deleted. You can undo or restore it later.')
        }
        confirmLabel={t('space.ui.delete', 'Delete')}
        busy={dialogBusy}
        error={dialogError}
        onClose={() => setDeleteTarget(undefined)}
        onConfirm={() =>
          void runMutation(async () => {
            if (!deleteTarget) return;
            const entry = await deleteSpaceEntry(
              space,
              deleteTarget,
              current?.inventoryDigest,
              new AbortController().signal,
              spaceTransport,
            );
            clearDraft(spacePageDraftStore, spaceDraftKey(hostId, space, deleteTarget));
            if (path === deleteTarget) setPath(undefined);
            setDeleteTarget(undefined);
            setUndoBanner({ hostId: spaceTransport?.hostId ?? 'local', entry });
          })
        }
      />

      <SpaceTrashDialog
        open={trashOpen}
        entries={trashEntries}
        collisionEntry={trashCollision}
        error={dialogError}
        onClose={() => {
          setTrashOpen(false);
          setTrashCollision(undefined);
        }}
        onRestore={(entry, renameOnConflict) =>
          void runMutation(async () => {
            try {
              const restored = await restoreSpaceTrash(
                entry.entryId,
                { renameOnConflict },
                new AbortController().signal,
                spaceTransport,
              );
              setTrashCollision(undefined);
              if (restored.restoredKind === 'space') setSpace(restored.spaceId);
            } catch (error) {
              const status = (error as { status?: number })?.status;
              if (status === 409) {
                setTrashCollision(entry);
              }
              throw error instanceof Error ? error : new Error(String(error), { cause: error });
            }
          })
        }
        onPurge={(entry) =>
          void runMutation(async () => {
            await purgeSpaceTrash(entry.entryId, new AbortController().signal, spaceTransport);
            if (trashCollision?.entryId === entry.entryId) setTrashCollision(undefined);
          })
        }
      />

      <OpenInSessionDialog
        open={pickerTarget !== undefined}
        fileName={pickerTarget?.split('/').at(-1) ?? pickerTarget ?? ''}
        spaceLabel={currentSpaceLabel}
        hostLabel={hostLabel}
        sessions={pickerSessions}
        loading={pickerLoading}
        error={pickerError}
        busy={pickerBusy}
        onClose={() => {
          if (!pickerBusy) setPickerTarget(undefined);
        }}
        onRetry={() => {
          setPickerLoading(true);
          setPickerError(undefined);
          setPickerAttempt((v) => v + 1);
        }}
        onSelectSession={(targetSessionId) => {
          if (!pickerTarget || !openSpaceItemInSession || pickerBusy) return;
          const targetFile = pickerTarget;
          setPickerBusy(true);
          void openSpaceItemInSession({
            hostId: spaceTransport?.hostId,
            spaceId: space,
            path: targetFile,
            sessionId: targetSessionId,
          })
            .then((outcome) => {
              setPickerTarget(undefined);
              handleHandoffOutcome(outcome);
            })
            .finally(() => setPickerBusy(false));
        }}
        onCreateSession={() => {
          if (!pickerTarget || !openSpaceItemInSession || pickerBusy) return;
          const targetFile = pickerTarget;
          setPickerBusy(true);
          void openSpaceItemInSession({
            hostId: spaceTransport?.hostId,
            spaceId: space,
            path: targetFile,
            createNew: true,
          })
            .then((outcome) => {
              setPickerTarget(undefined);
              handleHandoffOutcome(outcome);
            })
            .finally(() => setPickerBusy(false));
        }}
      />
      <SpaceUnsavedGuardDialog
        open={pendingGuard !== undefined}
        pageTitle={path ? pageTitleFromPath(path) : ''}
        mode={
          currentDraft?.status === 'conflict' ? 'conflict' : currentDraft?.status === 'missing' ? 'missing' : 'dirty'
        }
        saving={currentDraft?.status === 'saving' || recoveryBusy}
        onStay={() => setPendingGuard(undefined)}
        onDiscard={() => {
          const next = pendingGuard?.action;
          const wasConflict = currentDraft?.status === 'conflict';
          if (currentDraftKey) discardDraft(spacePageDraftStore, currentDraftKey);
          if (wasConflict) {
            forceFreshLoadRef.current = true;
            setDraftReloadTick((v) => v + 1);
          }
          setPendingGuard(undefined);
          next?.();
        }}
        onSave={() => {
          const next = pendingGuard?.action;
          void handleSaveDraft().then((savedClean) => {
            if (savedClean) {
              setPendingGuard(undefined);
              next?.();
            }
          });
        }}
        onSaveAsCopy={() => {
          const next = pendingGuard?.action;
          void handleSaveAsCopy().then((saved) => {
            if (saved) {
              setPendingGuard(undefined);
              next?.();
            }
          });
        }}
        onRecreateHere={() => {
          const next = pendingGuard?.action;
          void handleRecreateHere().then((saved) => {
            if (saved) {
              setPendingGuard(undefined);
              next?.();
            }
          });
        }}
      />
      <SpaceDirtyDeleteDialog
        open={dirtyDeleteTarget !== undefined}
        name={
          dirtyDeleteTarget?.kind === 'space'
            ? currentSpaceLabel
            : (dirtyDeleteTarget?.path.split('/').at(-1) ?? dirtyDeleteTarget?.path ?? '')
        }
        busy={dialogBusy}
        onKeepEditing={() => setDirtyDeleteTarget(undefined)}
        onDiscardAndDelete={() => {
          const target = dirtyDeleteTarget;
          if (!target) return;
          void runMutation(async () => {
            if (target.kind === 'space') {
              const entry = await deleteCustomSpace(
                space,
                current?.inventoryDigest,
                new AbortController().signal,
                spaceTransport,
              );
              for (const dirtyPath of dirtyPaths) {
                clearDraft(spacePageDraftStore, spaceDraftKey(hostId, space, dirtyPath));
              }
              setDirtyDeleteTarget(undefined);
              setPath(undefined);
              setSpace(PERSONAL.id);
              setUndoBanner({ hostId: spaceTransport?.hostId ?? 'local', entry });
            } else {
              const entry = await deleteSpaceEntry(
                space,
                target.path,
                current?.inventoryDigest,
                new AbortController().signal,
                spaceTransport,
              );
              clearDraft(spacePageDraftStore, spaceDraftKey(hostId, space, target.path));
              if (path === target.path) setPath(undefined);
              setDirtyDeleteTarget(undefined);
              setUndoBanner({ hostId: spaceTransport?.hostId ?? 'local', entry });
            }
          });
        }}
      />
    </>
  );
}
