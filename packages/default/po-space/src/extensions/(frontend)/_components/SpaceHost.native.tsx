import { useT, type SpaceTransportBinding, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyButton,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  FileIcon,
  FileList,
  FileViewer,
  fontOf,
  Input,
  ListRow,
  LoadingState,
  Markdown,
  Panel,
  SegmentedControl,
  Select,
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  StatusBadge,
  Textarea,
  type FileItem,
  type FileViewerProps,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { SPACE_REFRESH_MS } from '../../../constants/space';
import { SpaceApiError, SpaceDenied } from '../../../dataTypes/spaceApiErrors';
import type { SpaceListing, SpaceSummary, SpaceTemplates, SpaceTrashEntry } from '../../../types/space';
import { disambiguateHostLabels } from '../_lib/hostLabel';
import {
  createCustomSpace,
  deleteCustomSpace,
  deleteSpaceEntry,
  fetchComputerFiles,
  fetchSpaceFiles,
  fetchSpaceMedia,
  fetchSpacePreview,
  fetchSpaces,
  fetchSpaceTemplates,
  fetchSpaceTrash,
  prepareSpaceSave,
  purgeSpaceTrash,
  readSpaceText,
  renameSpaceEntry,
  requestSpaceTemplate,
  restoreSpaceTrash,
  writeSpaceFile,
} from '../_lib/spaceApi.native';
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
  hasLocalDraftChanges,
  isSpaceDraftDirty,
  markDraftAccessState,
  rebaseDraftForKeepMine,
  reconcileListingRevision,
  reloadDraftFromRemote,
  seedCreatedDraft,
  spaceDraftKey,
  spacePageDraftStore,
  spaceRevisionKey,
  type SpacePageDraftEntry,
} from '../_lib/spacePageDraft';
import {
  buildSpacePageTree,
  filterPageTree,
  flattenVisiblePageNodes,
  isMarkdownPagePath,
  isReservedRootWorkflowPage,
  nextCopyPath,
  nextUntitledPath,
  pageTitleFromPath,
  parentDirectoryOf,
  sanitizePageTitleToPath,
  subpageFolderForPage,
} from '../_lib/spacePages';
import { sha256Hex } from '../_lib/spaceSha256';
import {
  computersOfOwner,
  parseSpaceReference,
  spaceLabel,
  spaceReference,
  type PairedComputer,
} from '../_lib/spaceView';

const SPACE_LOG_RANK = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, none: 100 } as const;

function emitSpaceWarning(message: string, ...details: unknown[]): void {
  const raw = (globalThis as { __PO_LOG_LEVEL__?: unknown }).__PO_LOG_LEVEL__;
  const token = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
  const min =
    token === 'trace' || token === 'all'
      ? 'trace'
      : token === 'debug'
        ? 'debug'
        : token === 'info'
          ? 'info'
          : token === 'warn' || token === 'warning'
            ? 'warn'
            : token === 'error'
              ? 'error'
              : token === 'fatal'
                ? 'fatal'
                : token === 'none' || token === 'silent' || token === 'off'
                  ? 'none'
                  : (globalThis as { __DEV__?: boolean }).__DEV__ === true
                    ? 'debug'
                    : 'info';
  if (SPACE_LOG_RANK.warn < SPACE_LOG_RANK[min]) return;
  const sink = (globalThis as { console?: { warn?: (...args: unknown[]) => void; log?: (...args: unknown[]) => void } })
    .console;
  const fn = sink?.warn ?? sink?.log;
  if (typeof fn === 'function') fn.call(sink, message, ...details);
}

// @tanstack/react-store is not a native host module, so subscribe through React directly.
const subscribeSpacePageDraft = (listener: () => void) => {
  const subscription = spacePageDraftStore.subscribe(listener);
  return () => subscription.unsubscribe();
};
const getSpacePageDraftState = () => spacePageDraftStore.state;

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

/** A listing as the phone shows it: a refusal clears the names, unlike a retryable failure. */
type PhoneListing = SpaceListing & { denied?: boolean; version?: number };

export interface NativeSpaceUndoBanner {
  readonly hostId: string;
  readonly entry: SpaceTrashEntry;
}

export interface NativeSpaceHandoffBanner {
  readonly kind: 'preview-only' | 'failed';
  readonly message: string;
  readonly sessionId?: string;
}

/** Poll independently of sessions, including when no session is running. */
function useSpace(space: string, transport?: SpaceTransportBinding) {
  const [state, setState] = useState<{
    space: string;
    spaces: SpaceSummary[];
    listing?: PhoneListing;
    trash: SpaceTrashEntry[];
  }>({
    space,
    spaces: [PERSONAL],
    trash: [],
  });
  const [attempt, setAttempt] = useState(0);
  const refreshEpochRef = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const epoch = ++refreshEpochRef.current;
      let denied = false;
      try {
        const [spaces, listing] = await Promise.all([
          fetchSpaces(controller.signal, transport),
          fetchSpaceFiles(space, controller.signal, transport),
        ]);
        if (!controller.signal.aborted && epoch === refreshEpochRef.current) {
          setState((current) => ({
            space,
            spaces,
            listing: { ...listing, version: (current.listing?.version ?? 0) + 1 },
            trash: current.trash,
          }));
          const updateTrash = (trash: SpaceTrashEntry[]) => {
            if (!controller.signal.aborted && epoch === refreshEpochRef.current) {
              setState((current) => (current.listing?.denied ? current : { ...current, trash }));
            }
          };
          void fetchSpaceTrash(controller.signal, transport).then(updateTrash, (error: unknown) => {
            if (controller.signal.aborted || epoch !== refreshEpochRef.current) return;
            if (!(error instanceof SpaceDenied)) emitSpaceWarning('[po-space] Trash refresh failed:', error);
            updateTrash([]);
          });
        }
      } catch (error) {
        denied = error instanceof SpaceDenied;
        if (denied) refreshEpochRef.current += 1;
        if (!controller.signal.aborted)
          setState((current) => ({
            space,
            spaces: current.spaces,
            trash: denied ? [] : current.trash,
            listing: denied
              ? { items: [], folders: [], denied: true, version: (current.listing?.version ?? 0) + 1 }
              : {
                  items: current.space === space ? (current.listing?.items ?? []) : [],
                  folders: current.space === space ? (current.listing?.folders ?? []) : [],
                  error: error instanceof Error ? error.message : String(error),
                  version: current.listing?.version,
                },
          }));
      } finally {
        if (!controller.signal.aborted && !denied) timer = setTimeout(() => void refresh(), SPACE_REFRESH_MS);
      }
    };
    void refresh();
    return () => {
      refreshEpochRef.current += 1;
      controller.abort();
      clearTimeout(timer);
    };
  }, [space, attempt, transport]);
  return {
    spaces: state.spaces,
    listing: state.space === space ? state.listing : undefined,
    trash: state.trash,
    retry: () => setAttempt((value) => value + 1),
  };
}

/** One paired computer's spaces as the Home card sees them. Tapping any reachable row opens its origin computer. */
export interface SpaceComputer {
  hostId: string;
  current: boolean;
  label: string;
  listing?: PhoneListing;
  offline?: boolean;
}

/** One card for every paired computer: the newest files across them, named with their computer when there are several. */
export function SpaceHomeCardView({
  computers,
  onOpen,
  onRetryOffline,
}: {
  computers: readonly SpaceComputer[];
  onOpen?: (path?: string, hostId?: string) => void;
  onRetryOffline?: (hostId: string) => void;
}) {
  const t = useT();
  const several = computers.length > 1;
  const hostLabelsById = useMemo(
    () => disambiguateHostLabels(computers.map((c) => ({ hostId: c.hostId, label: c.label }))),
    [computers],
  );
  const labelOf = (computer: SpaceComputer) => hostLabelsById.get(computer.hostId) ?? computer.label;
  const files = computers.flatMap((computer) => (computer.listing?.items ?? []).map((item) => ({ ...item, computer })));
  const newest = files.sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, 3);
  const loading = computers.every((computer) => !computer.offline && !computer.listing);
  const failed = computers.filter((computer) => computer.listing?.denied || computer.listing?.error !== undefined);
  const away = computers.filter((computer) => computer.offline);
  const failure = (computer: SpaceComputer) =>
    computer.listing?.denied
      ? several
        ? t('space.ui.computerDenied', "{computer}: you don't have access", { computer: labelOf(computer) })
        : t('space.ui.denied', "You don't have access")
      : several
        ? t('space.ui.computerListFailed', "{computer}: couldn't load files", { computer: labelOf(computer) })
        : t('space.ui.listFailed', "Couldn't load files");
  return (
    <Panel>
      <ListRow
        title={t('space.ui.title', 'Space')}
        leading={<FileIcon color="hi" />}
        trailing={
          <Badge>
            {files.length === 1
              ? t('space.ui.fileCountOne', '{count} file', { count: files.length })
              : t('space.ui.fileCount', '{count} files', { count: files.length })}
          </Badge>
        }
        onPress={onOpen ? () => onOpen() : undefined}
        disclosure
        accessibilityLabel={t('space.ui.open', 'Open Space')}
      />
      {loading ? (
        <ListRow title={t('space.ui.loading', 'Loading files...')} />
      ) : newest.length === 0 && failed.length === 0 && away.length === 0 ? (
        <ListRow
          title={t('space.ui.noFiles', 'No files yet')}
          description={t('space.ui.moveHelp', 'Move a session file to Space to keep it here.')}
        />
      ) : (
        newest.map((item) => (
          <ListRow
            key={`${item.computer.hostId}:${item.path}`}
            title={item.name}
            description={several ? `${labelOf(item.computer)} · ${item.path}` : item.path}
            onPress={onOpen ? () => onOpen(item.path, item.computer.hostId) : undefined}
            disclosure
          />
        ))
      )}
      {failed.map((computer) => (
        <ListRow key={`error:${computer.hostId}`} title={failure(computer)} />
      ))}
      {away.map((computer) => (
        <ListRow
          key={`offline:${computer.hostId}`}
          title={t('space.ui.offline', '{computer} is offline', { computer: labelOf(computer) })}
          description={t('space.ui.reconnectHelp', 'Its files show here again when it reconnects.')}
          trailing={
            onRetryOffline ? (
              <Button size="sm" variant="outline" onPress={() => onRetryOffline(computer.hostId)}>
                {t('space.ui.retry', 'Retry')}
              </Button>
            ) : undefined
          }
        />
      ))}
    </Panel>
  );
}

/** Every computer's Personal space, polled together; a computer that is not connected shows as offline. */
function useComputers(
  computers: readonly PairedComputer[],
  current: string | undefined,
  retryTick: number,
): SpaceComputer[] {
  const [listings, setListings] = useState<Record<string, PhoneListing>>({});
  const key = JSON.stringify(computers.map((computer) => [computer.hostId, computer.connected !== false]));
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reachable = (JSON.parse(key) as [string, boolean][]).filter(([, connected]) => connected);
    const refresh = async () => {
      const asked = reachable;
      const results = await Promise.allSettled(
        asked.map(([hostId]) => fetchComputerFiles(hostId, PERSONAL.id, controller.signal)),
      );
      if (controller.signal.aborted) return;
      setListings((before) => ({
        ...before,
        ...Object.fromEntries(
          results.map((result, index): [string, PhoneListing] => {
            const hostId = asked[index]![0];
            if (result.status === 'fulfilled') return [hostId, result.value];
            if (result.reason instanceof SpaceDenied) return [hostId, { items: [], denied: true }];
            const error = result.reason instanceof Error ? result.reason.message : String(result.reason);
            return [hostId, { items: before[hostId]?.items ?? [], error }];
          }),
        ),
      }));
      reachable = asked.filter((_, index) => {
        const result = results[index]!;
        return !(result.status === 'rejected' && result.reason instanceof SpaceDenied);
      });
      if (reachable.length > 0) timer = setTimeout(() => void refresh(), SPACE_REFRESH_MS);
    };
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [key, retryTick]);
  return computers.map((computer) => {
    const base = { hostId: computer.hostId, current: computer.hostId === current, label: computer.label };
    return computer.connected === false ? { ...base, offline: true } : { ...base, listing: listings[computer.hostId] };
  });
}

function CombinedHomeCard({
  computers,
  current,
  onOpen,
}: {
  computers: readonly PairedComputer[];
  current: string | undefined;
  onOpen: (path?: string, hostId?: string) => void;
}) {
  const [retryTick, setRetryTick] = useState(0);
  return (
    <SpaceHomeCardView
      computers={useComputers(computers, current, retryTick)}
      onOpen={onOpen}
      onRetryOffline={() => setRetryTick((v) => v + 1)}
    />
  );
}

function LocalHomeCard({
  onOpen,
  transport,
}: {
  onOpen: (path?: string, hostId?: string) => void;
  transport?: SpaceTransportBinding;
}) {
  const t = useT();
  const { listing } = useSpace(PERSONAL.id, transport);
  return (
    <SpaceHomeCardView
      computers={[
        {
          hostId: transport?.hostId ?? 'local',
          current: true,
          label: t('space.ui.thisComputer', 'This computer'),
          listing,
        },
      ]}
      onOpen={onOpen}
    />
  );
}

/** The native shell passes the paired computers; without them the card reads this computer only. */
export function SpaceHomeCard(
  props: WebPluginSlotProps & { host?: { hostId?: string; connectedHosts: readonly PairedComputer[] } },
) {
  const computers = computersOfOwner(props.host?.connectedHosts ?? [], props.host?.hostId);
  const onOpen = (path?: string, originHostId?: string) => {
    const pageId =
      originHostId && originHostId !== 'local' && originHostId !== props.host?.hostId
        ? `${originHostId}/space`
        : 'space';
    props.openPage?.(pageId, path === undefined ? undefined : spaceReference(PERSONAL.id, path));
  };
  return computers.length > 0 ? (
    <CombinedHomeCard computers={computers} current={props.host?.hostId} onOpen={onOpen} />
  ) : (
    <LocalHomeCard onOpen={onOpen} transport={props.spaceTransport} />
  );
}

/** Local sheet for creating a space or renaming a leaf page with non-empty validation, busy state, and inline error. */
export function SpaceNameSheet({
  open,
  title,
  placeholder,
  submitLabel,
  initialValue = '',
  busy = false,
  error,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  placeholder: string;
  submitLabel: string;
  initialValue?: string;
  busy?: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (trimmedName: string) => Promise<void> | void;
}) {
  const t = useT();
  const [value, setValue] = useState(initialValue);
  const [localError, setLocalError] = useState<string | undefined>();
  const resetKey = `${String(open)}\0${initialValue}\0${title}`;
  const [prevKey, setPrevKey] = useState(resetKey);
  if (prevKey !== resetKey) {
    setPrevKey(resetKey);
    setValue(initialValue);
    setLocalError(undefined);
  }

  const handleSubmit = () => {
    const trimmed = value.trim();
    if (!trimmed) {
      setLocalError(t('space.dialog.nameRequired', 'Enter a name to continue.'));
      return;
    }
    setLocalError(undefined);
    void onSubmit(trimmed);
  };

  return (
    <Sheet open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <SheetContent
        snapPoints={['50%']}
        dismissible={!busy}
        footer={
          <SheetFooter>
            <View style={styles.sheetFooterEnd}>
              <Button size="sm" variant="ghost" disabled={busy} onPress={onClose}>
                {t('space.ui.cancel', 'Cancel')}
              </Button>
              <Button size="sm" variant="primary" disabled={busy || !value.trim()} onPress={handleSubmit}>
                {busy ? t('space.editor.saving', 'Saving...') : submitLabel}
              </Button>
            </View>
          </SheetFooter>
        }
      >
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <View style={styles.sheetBodyContent}>
            <Input
              value={value}
              onChangeText={(next) => {
                setValue(next);
                if (localError) setLocalError(undefined);
              }}
              placeholder={placeholder}
              accessibilityLabel={title}
              disabled={busy}
            />
            {localError || error ? <Text style={styles.errorText}>{localError ?? error}</Text> : null}
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

function SpaceConfirmDeleteSheet({
  open,
  title,
  description,
  cancelLabel,
  confirmLabel,
  busy = false,
  error,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  description: string;
  cancelLabel: string;
  confirmLabel: string;
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Sheet open={open} onOpenChange={(next) => !next && !busy && onCancel()}>
      <SheetContent
        snapPoints={['45%']}
        dismissible={!busy}
        footer={
          <SheetFooter>
            <View style={styles.sheetFooterEnd}>
              <Button size="sm" variant="ghost" disabled={busy} onPress={onCancel}>
                {cancelLabel}
              </Button>
              <Button size="sm" variant="danger" disabled={busy} onPress={onConfirm}>
                {confirmLabel}
              </Button>
            </View>
          </SheetFooter>
        }
      >
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <View style={styles.sheetBodyContent}>
            <Text style={styles.handoffText}>{description}</Text>
            {error ? <Text style={styles.errorText}>{error}</Text> : null}
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

export function SpaceHostPageView({
  spaces,
  space,
  onSpaceChange,
  hostLabel,
  pageHosts,
  activeHostId,
  onSwitchHost,
  listing,
  trashCount = 0,
  onOpenTrash,
  onCreateSpace,
  onDeleteSpace,
  onCreatePage,
  creatingPage,
  onOpenTemplates,
  onRetry,
  onOpen,
  viewMode: controlledViewMode,
  onViewModeChange,
  undoBanner,
  onUndoDelete,
  onDismissUndo,
  handoffBanner,
  onOpenCreatedSession,
  onDismissHandoff,
}: {
  spaces: readonly SpaceSummary[];
  space: string;
  onSpaceChange: (space: string) => void;
  hostLabel?: string;
  pageHosts?: readonly { readonly id: string; readonly label: string }[];
  activeHostId?: string;
  onSwitchHost?: (hostId: string) => void;
  listing?: PhoneListing;
  trashCount?: number;
  onOpenTrash?: () => void;
  onCreateSpace?: () => void;
  onDeleteSpace?: () => void;
  onCreatePage?: (parentFolder?: string) => void;
  creatingPage?: boolean;
  onOpenTemplates?: () => void;
  onRetry?: () => void;
  onOpen: (path: string) => void;
  viewMode?: 'pages' | 'files';
  onViewModeChange?: (mode: 'pages' | 'files') => void;
  undoBanner?: NativeSpaceUndoBanner;
  onUndoDelete?: (entry: SpaceTrashEntry) => void;
  onDismissUndo?: () => void;
  handoffBanner?: NativeSpaceHandoffBanner;
  onOpenCreatedSession?: (sessionId: string) => void;
  onDismissHandoff?: () => void;
}) {
  const t = useT();
  const currentSpace = spaces.find((entry) => entry.id === space);
  const currentSpaceLabel = spaceLabel(space, currentSpace?.label, t);
  const canWrite = currentSpace?.capabilities?.writeFiles ?? space === 'personal';
  const canDeleteSpace = currentSpace?.capabilities?.deleteSpace === true;
  const multiHost = (pageHosts?.length ?? 0) > 1 && onSwitchHost !== undefined;
  const [internalMode, setInternalMode] = useState<'pages' | 'files'>(controlledViewMode ?? 'pages');
  const [pageFilter, setPageFilter] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const mode = controlledViewMode ?? internalMode;
  const setMode = onViewModeChange ?? setInternalMode;

  const hostLabelsById = useMemo(
    () =>
      pageHosts
        ? disambiguateHostLabels(pageHosts.map((h) => ({ hostId: h.id, label: h.label })))
        : new Map<string, string>(),
    [pageHosts],
  );
  const resolvedHostLabel = (activeHostId ? hostLabelsById.get(activeHostId) : undefined) ?? hostLabel;

  const pageTree = useMemo(
    () =>
      buildSpacePageTree(
        (listing?.items ?? []).map((item) => ({
          path: item.path,
          name: item.name,
          size: item.size,
          modifiedAt: item.modifiedAt,
        })),
        listing?.folders ?? [],
      ),
    [listing?.items, listing?.folders],
  );
  const filtering = pageFilter.trim().length > 0;
  const isGenuinelyEmpty = pageTree.length === 0;
  const visibleNodes = useMemo(
    () => flattenVisiblePageNodes(filterPageTree(pageTree, pageFilter), expanded, filtering),
    [pageTree, pageFilter, expanded, filtering],
  );
  const duplicateTitles = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { node } of visibleNodes) {
      if (node.kind !== 'folder') {
        counts.set(node.title, (counts.get(node.title) ?? 0) + 1);
      }
    }
    return counts;
  }, [visibleNodes]);

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content}>
        {/* Row 1: Host identity + Host More menu (sole Recently deleted) */}
        <View style={styles.headerRow}>
          <View style={styles.headerTitleCol}>
            <Text accessibilityRole="header" style={styles.title}>
              {t('space.ui.title', 'Space')}
            </Text>
            {multiHost ? (
              <DropdownMenu>
                <DropdownMenuTrigger size="sm" variant="ghost">
                  {resolvedHostLabel ?? t('space.ui.thisComputer', 'This computer')}
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuRadioGroup value={activeHostId ?? ''} onValueChange={onSwitchHost}>
                    {pageHosts!.map((host) => (
                      <DropdownMenuRadioItem key={host.id} value={host.id}>
                        {hostLabelsById.get(host.id) ?? host.label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : resolvedHostLabel ? (
              <Text style={styles.subtitle}>{resolvedHostLabel}</Text>
            ) : null}
          </View>
          {onOpenTrash ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                size="sm"
                variant="ghost"
                accessibilityLabel={t('space.ui.moreActions', 'More actions')}
              >
                {t('space.ui.more', 'More')}
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={onOpenTrash}>
                  {trashCount > 0
                    ? t('space.ui.trashCount', 'Recently deleted ({count})', { count: trashCount })
                    : t('space.ui.trash', 'Recently deleted')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </View>

        {/* Row 2: Space switcher DropdownMenu + Pages | Files SegmentedControl */}
        <View style={styles.controlsRow}>
          <DropdownMenu>
            <DropdownMenuTrigger
              size="sm"
              variant="ghost"
              accessibilityLabel={t('space.ui.switchSpace', 'Switch space')}
            >
              {currentSpaceLabel}
            </DropdownMenuTrigger>
            <DropdownMenuContent>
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
              {canDeleteSpace && onDeleteSpace ? (
                <DropdownMenuItem variant="destructive" onSelect={onDeleteSpace}>
                  {t('space.ui.deleteSpace', 'Delete space')}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>

          <SegmentedControl
            value={mode}
            onValueChange={(next) => setMode(next === 'files' ? 'files' : 'pages')}
            options={[
              { value: 'pages', label: t('space.ui.pagesTab', 'Pages') },
              { value: 'files', label: t('space.ui.filesTab', 'Files') },
            ]}
          />
        </View>

        {handoffBanner ? (
          <Panel>
            <View style={styles.handoffBody}>
              <Text style={styles.handoffText}>{handoffBanner.message}</Text>
              <View style={styles.undoActions}>
                {handoffBanner.sessionId && onOpenCreatedSession ? (
                  <Button size="sm" variant="outline" onPress={() => onOpenCreatedSession(handoffBanner.sessionId!)}>
                    {t('space.handoff.openCreated', 'Open created session')}
                  </Button>
                ) : null}
                {onDismissHandoff ? (
                  <Button size="sm" variant="ghost" onPress={onDismissHandoff}>
                    {t('space.ui.dismiss', 'Dismiss')}
                  </Button>
                ) : null}
              </View>
            </View>
          </Panel>
        ) : null}

        {mode === 'pages' ? (
          listing?.denied ? (
            <EmptyState
              title={t('space.state.denied', "You don't have access to this space")}
              action={onRetry ? { label: t('space.ui.tryAgain', 'Try again'), onAction: onRetry } : undefined}
            />
          ) : (
            <View style={styles.pagesSection}>
              {/* Row 3: Pages-only Filter + outline '+' (hidden when unfilteredTree is empty) */}
              {!isGenuinelyEmpty ? (
                <View style={styles.filterRow}>
                  <View style={styles.filterInput}>
                    <Input
                      value={pageFilter}
                      onChangeText={setPageFilter}
                      placeholder={t('space.ui.filterPages', 'Filter pages...')}
                      accessibilityLabel={t('space.ui.filterPages', 'Filter pages...')}
                    />
                  </View>
                  {canWrite && onCreatePage ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={creatingPage}
                      accessibilityLabel={
                        creatingPage ? t('space.pages.creating', 'Creating page...') : t('space.ui.newPage', 'New page')
                      }
                      onPress={() => onCreatePage(undefined)}
                    >
                      +
                    </Button>
                  ) : null}
                </View>
              ) : null}

              {listing?.error ? (
                <Panel>
                  <View style={styles.handoffBody}>
                    <Text style={styles.handoffText}>{listing.error}</Text>
                    {onRetry ? (
                      <Button size="sm" variant="outline" onPress={onRetry}>
                        {t('space.ui.tryAgain', 'Try again')}
                      </Button>
                    ) : null}
                  </View>
                </Panel>
              ) : null}

              {visibleNodes.length === 0 && !listing?.error ? (
                <EmptyState
                  title={
                    filtering
                      ? t('space.pages.noMatches', 'No matching pages.')
                      : t('space.pages.emptyTitle', 'Start writing in {space}', {
                          space: currentSpaceLabel,
                        })
                  }
                  description={
                    filtering
                      ? undefined
                      : t(
                          'space.pages.emptyDescription',
                          'Pages are stored as ordinary Markdown files addressable via @space: in eligible sessions.',
                        )
                  }
                  action={
                    !filtering && canWrite && onCreatePage
                      ? {
                          label: t('space.ui.newPage', 'New page'),
                          onAction: () => onCreatePage(undefined),
                        }
                      : undefined
                  }
                />
              ) : (
                <Panel>
                  {visibleNodes.map(({ node, depth }) => {
                    const isExpanded = filtering || expanded.has(node.id);
                    const hasDuplicateTitle = node.kind !== 'folder' && (duplicateTitles.get(node.title) ?? 0) > 1;
                    return (
                      <View key={node.id} style={[styles.treeRow, { paddingLeft: depth * 16 }]}>
                        <ListRow
                          title={node.title}
                          description={
                            node.kind === 'folder'
                              ? t('space.pages.folder', 'Folder')
                              : hasDuplicateTitle
                                ? node.path
                                : undefined
                          }
                          onPress={() => {
                            if (node.kind === 'folder') toggleExpand(node.id);
                            else onOpen(node.path);
                          }}
                          trailing={
                            <View style={styles.undoActions}>
                              {node.children.length > 0 ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  accessibilityLabel={
                                    isExpanded
                                      ? t('space.pages.collapse', 'Collapse {title}', { title: node.title })
                                      : t('space.pages.expand', 'Expand {title}', { title: node.title })
                                  }
                                  onPress={() => toggleExpand(node.id)}
                                >
                                  {isExpanded ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} />}
                                </Button>
                              ) : null}
                              {node.kind === 'folder' && canWrite && onCreatePage ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  accessibilityLabel={t('space.pages.addSubpage', 'Add subpage under {title}', {
                                    title: node.title,
                                  })}
                                  onPress={() => onCreatePage(node.path)}
                                >
                                  +
                                </Button>
                              ) : null}
                            </View>
                          }
                        />
                      </View>
                    );
                  })}
                </Panel>
              )}

              {canWrite && onOpenTemplates ? (
                <View style={styles.footerRow}>
                  <Button size="sm" variant="ghost" onPress={onOpenTemplates}>
                    {t('space.ui.fromTemplateEllipsis', 'From template...')}
                  </Button>
                </View>
              ) : null}
            </View>
          )
        ) : (
          <FileList
            label={currentSpaceLabel}
            emptyText={t('space.ui.emptyEligible', 'Files here are available in eligible sessions on this computer.')}
            items={listing?.items ?? []}
            loading={!listing}
            error={listing?.denied ? t('space.state.denied', "You don't have access to this space") : listing?.error}
            onRetry={onRetry}
            onOpen={onOpen}
            grid
          />
        )}
      </ScrollView>

      {undoBanner ? (
        <View key={`${undoBanner.hostId}:${undoBanner.entry.entryId}`} style={styles.undoBar}>
          <Text style={styles.undoText}>
            {undoBanner.entry.kind === 'space'
              ? t('space.undo.deletedSpaceShort', 'Deleted "{name}" ({count} files)', {
                  name: undoBanner.entry.name,
                  count: undoBanner.entry.itemCount,
                })
              : t('space.undo.deletedItemShort', 'Deleted "{name}"', { name: undoBanner.entry.name })}
          </Text>
          <View style={styles.undoActions}>
            {onUndoDelete ? (
              <Button size="sm" variant="outline" onPress={() => onUndoDelete(undoBanner.entry)}>
                {t('space.ui.undo', 'Undo')}
              </Button>
            ) : null}
            {onDismissUndo ? (
              <Button size="sm" variant="ghost" onPress={onDismissUndo}>
                {t('space.ui.dismiss', 'Dismiss')}
              </Button>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** One open non-Markdown space file, with Back and More (Delete) actions above it. */
export function SpaceHostPreviewView({
  label,
  onBack,
  onDelete,
  ...viewer
}: FileViewerProps & {
  label: string;
  onBack: () => void;
  onDelete?: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.screen}>
      <View style={styles.previewActions}>
        <Button variant="ghost" size="sm" onPress={onBack}>
          {t('space.ui.backTo', 'Back to {space}', { space: label })}
        </Button>
        {onDelete ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              size="sm"
              variant="ghost"
              accessibilityLabel={t('space.ui.moreActions', 'More actions')}
            >
              {t('space.ui.more', 'More')}
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                {t('space.ui.delete', 'Delete')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </View>
      <FileViewer {...viewer} />
    </View>
  );
}

/** Readable Markdown page screen on phone with 320px-safe top bar, native CopyButton, and calm problem states. */
export function SpaceHostPageReaderView({
  space,
  spaceLabel: label,
  path,
  draft,
  canWrite,
  canDelete,
  hasChildFolder = false,
  onBack,
  onEdit,
  onAddSubpage,
  onRenamePage,
  onDelete,
  onRetry,
  fallbackViewer,
}: {
  space: string;
  spaceLabel: string;
  path: string;
  draft?: SpacePageDraftEntry;
  canWrite: boolean;
  canDelete: boolean;
  hasChildFolder?: boolean;
  onBack: () => void;
  onEdit?: () => void;
  onAddSubpage?: () => void;
  onRenamePage?: () => void;
  onDelete?: () => void;
  onRetry?: () => void;
  fallbackViewer?: React.ReactNode;
}) {
  const t = useT();
  const reference = `@${spaceReference(space, path)}`;
  const status = draft?.status ?? 'loading';
  const dirtyChanges = hasLocalDraftChanges(draft);
  const isCleanMissing = status === 'missing' && !dirtyChanges;
  const isDirtyMissing = status === 'missing' && dirtyChanges;
  const isUnverifiedLoadError =
    status === 'error' && draft?.failedOp === 'load' && !draft?.baseSha256 && !draft?.readOnlyReason;
  const canEditPage =
    canWrite &&
    !draft?.readOnlyReason &&
    status !== 'loading' &&
    !isCleanMissing &&
    status !== 'denied' &&
    status !== 'read_only' &&
    !isUnverifiedLoadError;
  const canAddSub = canWrite && !isReservedRootWorkflowPage(path) && Boolean(onAddSubpage);
  const canRenameLeaf = canWrite && !hasChildFolder && Boolean(onRenamePage);
  const hasMoreItems = canAddSub || canRenameLeaf || (canDelete && Boolean(onDelete));

  return (
    <View style={styles.screen}>
      {/* Single-row 44pt top bar fitting 320px large text */}
      <View style={styles.previewActions}>
        <Button variant="ghost" size="sm" onPress={onBack}>
          {t('space.ui.back', 'Back')}
        </Button>
        <View style={styles.undoActions}>
          {canEditPage && onEdit ? (
            <Button variant="primary" size="sm" onPress={onEdit}>
              {t('space.editor.edit', 'Edit')}
            </Button>
          ) : null}
          {hasMoreItems ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                size="sm"
                variant="ghost"
                accessibilityLabel={t('space.ui.moreActions', 'More actions')}
              >
                {t('space.ui.more', 'More')}
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                {canAddSub ? (
                  <DropdownMenuItem onSelect={onAddSubpage!}>
                    {t('space.pages.addSubpageMenu', 'Add subpage')}
                  </DropdownMenuItem>
                ) : null}
                {canRenameLeaf ? (
                  <DropdownMenuItem onSelect={onRenamePage!}>
                    {t('space.dialog.renamePage', 'Rename page')}
                  </DropdownMenuItem>
                ) : null}
                {canDelete && onDelete ? (
                  <>
                    {canAddSub || canRenameLeaf ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuItem variant="destructive" onSelect={onDelete}>
                      {t('space.ui.delete', 'Delete')}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </View>
      </View>

      {draft?.readOnlyReason ? (
        <View style={styles.noticeBar}>
          <Text style={styles.undoText}>{draft.readOnlyReason}</Text>
        </View>
      ) : null}

      {draft?.readOnlyReason && fallbackViewer ? (
        fallbackViewer
      ) : status === 'loading' ? (
        <View style={styles.centeredBody}>
          <LoadingState label={t('space.editor.loadingPage', 'Loading page...')} />
        </View>
      ) : isCleanMissing ? (
        <View style={styles.centeredBody}>
          <EmptyState
            title={pageTitleFromPath(path)}
            description={t('space.ui.missingHelp', 'Po could not find {name}. It may have been moved or renamed.', {
              name: pageTitleFromPath(path),
            })}
            secondaryAction={{
              label: t('space.ui.backToSpace', 'Back to {space}', { space: label }),
              onAction: onBack,
            }}
          />
        </View>
      ) : isUnverifiedLoadError ? (
        <View style={styles.centeredBody}>
          <EmptyState
            tone="error"
            title={t('space.editor.loadErrorTitle', "Couldn't load this page")}
            description={t('space.editor.loadErrorHelp', 'Check the connection, then try again.')}
            action={onRetry ? { label: t('space.ui.tryAgain', 'Try again'), onAction: onRetry } : undefined}
          />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.refRow}>
            <Text style={styles.refText} numberOfLines={1}>
              {reference}
            </Text>
            <CopyButton text={reference} />
          </View>

          {isDirtyMissing ? (
            <Panel>
              <View style={styles.handoffBody}>
                <Text style={styles.handoffText}>
                  {t(
                    'space.editor.missingMessage',
                    'This page was removed outside this editor. Your draft is still here.',
                  )}
                </Text>
                {onEdit ? (
                  <View style={styles.undoActions}>
                    <Button size="sm" variant="primary" onPress={onEdit}>
                      {t('space.editor.openRecovery', 'Open recovery')}
                    </Button>
                  </View>
                ) : null}
              </View>
            </Panel>
          ) : null}

          <Markdown text={draft?.text ?? ''} />
        </ScrollView>
      )}
    </View>
  );
}

type NativeConflictConfirm = 'replace' | 'discard' | null;

/** Quick create/edit sheet on phone: 85% snap, sole header 'x', compact notice strip, and one contextual 44pt footer. */
export function SpaceHostEditSheet({
  open,
  path,
  draft,
  recoveryBusy = false,
  onClose,
  onChangeText,
  onSave,
  onReloadLatest,
  onKeepMine,
  onSaveAsCopy,
  onRecreateHere,
  onDiscard,
  onRetryAccess,
}: {
  open: boolean;
  path: string;
  draft?: SpacePageDraftEntry;
  recoveryBusy?: boolean;
  onClose: () => void;
  onChangeText: (next: string) => void;
  onSave: () => Promise<boolean> | boolean | void;
  onReloadLatest: () => void;
  onKeepMine: () => void;
  onSaveAsCopy: () => Promise<boolean> | void;
  onRecreateHere: () => Promise<boolean> | void;
  onDiscard: () => void;
  onRetryAccess?: () => void;
}) {
  const t = useT();
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const [conflictConfirm, setConflictConfirm] = useState<NativeConflictConfirm>(null);

  const resetKey = `${path}\0${String(open)}`;
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    setConfirmDismiss(false);
    setConflictConfirm(null);
  }

  const status = draft?.status ?? 'clean';
  const dirty = isSpaceDraftDirty(draft);
  const isSaveError = status === 'error' && draft?.failedOp === 'save';
  const isAccessLocked = status === 'read_only' || status === 'denied';
  const canSave = !draft?.readOnlyReason && !recoveryBusy && (status === 'dirty' || isSaveError);
  const title = pageTitleFromPath(path);

  const requestClose = () => {
    if (dirty) {
      setConfirmDismiss(true);
    } else {
      onClose();
    }
  };

  const handleSavePress = async (): Promise<boolean> => {
    const ok = (await onSave()) !== false;
    if (ok) {
      setConfirmDismiss(false);
    }
    return ok;
  };

  const badgeTone =
    status === 'conflict' || status === 'dirty' || status === 'saving'
      ? 'running'
      : status === 'error'
        ? 'error'
        : 'neutral';
  const badgeLabel =
    status === 'conflict'
      ? t('space.editor.statusConflict', 'Conflict')
      : status === 'missing'
        ? t('space.editor.statusMissing', 'Missing')
        : status === 'read_only'
          ? t('space.editor.statusReadOnly', 'Read-only')
          : status === 'denied'
            ? t('space.editor.statusDenied', 'Access denied')
            : status === 'saving'
              ? t('space.editor.statusSaving', 'Saving...')
              : status === 'dirty'
                ? t('space.editor.statusUnsaved', 'Unsaved')
                : status === 'error'
                  ? t('space.editor.statusError', 'Save error')
                  : t('space.editor.statusSaved', 'Saved');

  const noticeText = confirmDismiss
    ? t('space.guard.title', 'Save changes before leaving?')
    : status === 'conflict'
      ? t('space.editor.conflictMessage', 'This page changed elsewhere. Your draft is safe.')
      : status === 'missing'
        ? t('space.editor.missingMessage', 'This page was removed outside this editor. Your draft is still here.')
        : status === 'read_only'
          ? t(
              'space.editor.readOnlyNotice',
              'This space is read-only. Your local draft is still here so you can copy it or try again.',
            )
          : status === 'denied'
            ? t(
                'space.editor.deniedDraftNotice',
                'You no longer have access to this space. Your local draft is still here so you can copy it or try again.',
              )
            : isSaveError
              ? t('space.editor.saveErrorNotice', "Couldn't save your changes. Your draft is still here.")
              : undefined;

  const noticeStyle =
    status === 'conflict' ? styles.conflictStrip : isSaveError ? styles.errorStrip : styles.neutralStrip;

  const footer = (
    <SheetFooter>
      {confirmDismiss ? (
        <View style={styles.sheetFooterEnd}>
          <Button size="sm" variant="ghost" disabled={recoveryBusy} onPress={() => setConfirmDismiss(false)}>
            {t('space.guard.stay', 'Stay')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={recoveryBusy}
            onPress={() => {
              onDiscard();
              setConfirmDismiss(false);
              onClose();
            }}
          >
            {t('space.guard.discard', 'Discard')}
          </Button>
          {status === 'conflict' ? (
            <Button
              size="sm"
              variant="primary"
              disabled={recoveryBusy}
              onPress={() => {
                void Promise.resolve(onSaveAsCopy()).then((saved) => {
                  if (saved !== false) {
                    setConfirmDismiss(false);
                    onClose();
                  }
                });
              }}
            >
              {t('space.editor.saveMineAsCopy', 'Save mine as copy')}
            </Button>
          ) : status === 'missing' ? (
            <Button
              size="sm"
              variant="primary"
              disabled={recoveryBusy}
              onPress={() => {
                void Promise.resolve(onRecreateHere()).then((saved) => {
                  if (saved !== false) {
                    setConfirmDismiss(false);
                    onClose();
                  }
                });
              }}
            >
              {t('space.editor.recreateHere', 'Recreate here')}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              disabled={!canSave}
              onPress={() => {
                void handleSavePress().then((ok) => {
                  if (ok) onClose();
                });
              }}
            >
              {t('space.editor.saveAndClose', 'Save & close')}
            </Button>
          )}
        </View>
      ) : conflictConfirm ? (
        <View style={styles.sheetFooterEnd}>
          <Button size="sm" variant="ghost" disabled={recoveryBusy} onPress={() => setConflictConfirm(null)}>
            {t('space.ui.cancel', 'Cancel')}
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={recoveryBusy}
            onPress={() => {
              const action = conflictConfirm;
              setConflictConfirm(null);
              if (action === 'replace') onKeepMine();
              else onReloadLatest();
            }}
          >
            {conflictConfirm === 'replace'
              ? t('space.editor.replaceSavedVersion', 'Replace saved version')
              : t('space.editor.discardAndReload', 'Discard & reload')}
          </Button>
        </View>
      ) : status === 'conflict' ? (
        <View style={styles.sheetFooterEnd}>
          <Button size="sm" variant="primary" disabled={recoveryBusy} onPress={() => void onSaveAsCopy()}>
            {t('space.editor.saveMineAsCopy', 'Save mine as copy')}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger size="sm" variant="outline" disabled={recoveryBusy}>
              {t('space.editor.otherOptions', 'Other options')}
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem variant="destructive" onSelect={() => setConflictConfirm('replace')}>
                {t('space.editor.replaceSavedVersion', 'Replace saved version')}
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onSelect={() => setConflictConfirm('discard')}>
                {t('space.editor.discardAndReload', 'Discard & reload')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </View>
      ) : status === 'missing' ? (
        <View style={styles.sheetFooterEnd}>
          <Button
            size="sm"
            variant="ghost"
            disabled={recoveryBusy}
            onPress={() => {
              onDiscard();
              onClose();
            }}
          >
            {t('space.editor.discard', 'Discard')}
          </Button>
          <Button size="sm" variant="outline" disabled={recoveryBusy} onPress={() => void onSaveAsCopy()}>
            {t('space.editor.saveMineAsCopy', 'Save mine as copy')}
          </Button>
          <Button size="sm" variant="primary" disabled={recoveryBusy} onPress={() => void onRecreateHere()}>
            {t('space.editor.recreateHere', 'Recreate here')}
          </Button>
        </View>
      ) : isAccessLocked ? (
        <View style={styles.sheetFooterEnd}>
          <CopyButton text={draft?.text ?? ''} />
          {onRetryAccess ? (
            <Button size="sm" variant="outline" disabled={recoveryBusy} onPress={onRetryAccess}>
              {t('space.ui.tryAgain', 'Try again')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            disabled={recoveryBusy}
            onPress={() => {
              onDiscard();
              onClose();
            }}
          >
            {t('space.editor.discard', 'Discard')}
          </Button>
        </View>
      ) : isSaveError ? (
        <View style={styles.sheetFooterEnd}>
          <Button size="sm" variant="primary" disabled={recoveryBusy} onPress={() => void handleSavePress()}>
            {t('space.ui.tryAgain', 'Try again')}
          </Button>
        </View>
      ) : (
        <View style={styles.sheetFooterBetween}>
          <Text style={styles.subtitle}>
            {dirty ? t('space.pages.unsaved', 'Unsaved changes') : t('space.editor.statusSaved', 'Saved')}
          </Text>
          {canSave || status === 'saving' ? (
            <Button size="sm" variant="primary" disabled={!canSave} onPress={() => void handleSavePress()}>
              {status === 'saving' ? t('space.editor.saving', 'Saving...') : t('space.editor.save', 'Save')}
            </Button>
          ) : null}
        </View>
      )}
    </SheetFooter>
  );

  return (
    <Sheet open={open} onOpenChange={(next) => !next && requestClose()}>
      <SheetContent
        snapPoints={['85%']}
        keep={dirty}
        dismissible={!dirty}
        onCloseAttempt={requestClose}
        footer={footer}
      >
        <SheetHeader>
          <View style={styles.sheetTitleRow}>
            <SheetTitle>{t('space.editor.editTitle', 'Edit {title}', { title })}</SheetTitle>
            <StatusBadge tone={badgeTone}>{badgeLabel}</StatusBadge>
          </View>
        </SheetHeader>

        <SheetBody>
          <View style={styles.sheetBodyContent}>
            {noticeText ? (
              <View style={noticeStyle}>
                <Text style={styles.noticeText}>{noticeText}</Text>
              </View>
            ) : null}

            <Textarea
              value={draft?.text ?? ''}
              onChangeText={onChangeText}
              rows={10}
              disabled={isAccessLocked || Boolean(draft?.readOnlyReason)}
              placeholder={t('space.editor.bodyPlaceholder', 'Write Markdown...')}
              accessibilityLabel={t('space.editor.bodyLabel', 'Page content')}
            />
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

/** Native template creation sheet using Select (single filled primary Create, no guessed path preview). */
function SpaceHostTemplateSheet({
  space,
  transport,
  onClose,
  onCreated,
}: {
  space: string;
  transport?: SpaceTransportBinding;
  onClose: () => void;
  onCreated: (createdPath: string) => void;
}) {
  const t = useT();
  const [catalog, setCatalog] = useState<SpaceTemplates | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({});
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!transport) return;
    const controller = new AbortController();
    void fetchSpaceTemplates(space, controller.signal, transport)
      .then((data) => {
        if (!controller.signal.aborted) {
          setCatalog(data);
          setSelectedIndex(0);
          setValues({});
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setError(t('space.template.loadError', 'Could not load templates from this computer.'));
        }
      });
    return () => controller.abort();
  }, [space, transport, t]);

  const templates = catalog?.templates ?? [];
  const selected = templates[selectedIndex];

  const handleCreate = async () => {
    if (!transport || !selected) return;
    setCreating(true);
    setError(undefined);
    try {
      const preview = await requestSpaceTemplate(
        { space, set: selected.set, boilerplate: selected.name, variables: values, preview: true },
        new AbortController().signal,
        transport,
      );
      const created = await requestSpaceTemplate(
        { space, set: selected.set, boilerplate: selected.name, variables: values, expectedPath: preview.path },
        new AbortController().signal,
        transport,
      );
      onCreated(created.path);
    } catch {
      setError(t('space.template.createError', 'Could not create from template.'));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Sheet open onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        snapPoints={['85%']}
        footer={
          <SheetFooter>
            <View style={styles.sheetFooterEnd}>
              <Button size="sm" variant="ghost" disabled={creating} onPress={onClose}>
                {t('space.ui.cancel', 'Cancel')}
              </Button>
              <Button size="sm" variant="primary" disabled={creating || !selected} onPress={() => void handleCreate()}>
                {creating ? t('space.template.creating', 'Creating...') : t('space.template.create', 'Create')}
              </Button>
            </View>
          </SheetFooter>
        }
      >
        <SheetHeader>
          <SheetTitle>{t('space.ui.fromTemplate', 'From template')}</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <View style={styles.sheetBodyContent}>
            {error ? <Text style={styles.errorText}>{error}</Text> : null}
            {transport && !catalog && !error ? (
              <LoadingState label={t('space.template.loading', 'Loading templates...')} />
            ) : templates.length === 0 ? (
              <Text style={styles.subtitle}>
                {t('space.template.empty', 'No templates can create files in a Space.')}
              </Text>
            ) : (
              <>
                <Select
                  title={t('space.template.choice', 'Template')}
                  value={String(selectedIndex)}
                  onValueChange={(val) => {
                    setSelectedIndex(Number(val));
                    setValues({});
                  }}
                  options={templates.map((tmpl, idx) => ({
                    value: String(idx),
                    label: `${tmpl.name} (${tmpl.setLabel})`,
                  }))}
                />
                {Object.entries(
                  (selected?.variablesSchema.properties ?? {}) as Record<string, { description?: string }>,
                ).map(([varName, field]) => (
                  <Input
                    key={varName}
                    value={values[varName] ?? ''}
                    onChangeText={(val) => setValues((prev) => ({ ...prev, [varName]: val }))}
                    placeholder={field?.description || varName}
                    accessibilityLabel={varName}
                  />
                ))}
              </>
            )}
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

export interface SpaceHostTrashViewProps {
  entries: readonly SpaceTrashEntry[];
  collisionEntry?: SpaceTrashEntry;
  confirmPurge?: SpaceTrashEntry;
  busyEntryId?: string;
  error?: string;
  onClose: () => void;
  onRestore: (entry: SpaceTrashEntry, renameOnConflict?: boolean) => void;
  onRequestPurge: (entry: SpaceTrashEntry) => void;
  onCancelPurge: () => void;
  onConfirmPurge: (entry: SpaceTrashEntry) => void;
}

export function SpaceHostTrashView({
  entries,
  collisionEntry,
  confirmPurge,
  busyEntryId,
  error,
  onClose,
  onRestore,
  onRequestPurge,
  onCancelPurge,
  onConfirmPurge,
}: SpaceHostTrashViewProps) {
  const t = useT();
  return (
    <ScrollView contentContainerStyle={styles.content}>
      <View style={styles.headerRow}>
        <Text accessibilityRole="header" style={styles.title}>
          {t('space.trash.title', 'Recently deleted')}
        </Text>
        <Button size="sm" variant="ghost" onPress={onClose}>
          {t('space.ui.close', 'Close')}
        </Button>
      </View>
      {error ? (
        <View style={styles.errorStrip}>
          <Text style={styles.noticeText}>{error}</Text>
        </View>
      ) : null}
      {collisionEntry ? (
        <Panel>
          <View style={styles.handoffBody}>
            <Text style={styles.handoffText}>
              {t('space.trash.collisionShort', '"{name}" already exists. Both copies are intact.', {
                name: collisionEntry.name,
              })}
            </Text>
            <View style={styles.undoActions}>
              <Button
                size="sm"
                variant="primary"
                disabled={busyEntryId === collisionEntry.entryId}
                onPress={() => onRestore(collisionEntry, true)}
              >
                {t('space.trash.restoreCopyShort', 'Restore as copy')}
              </Button>
            </View>
          </View>
        </Panel>
      ) : null}
      {confirmPurge ? (
        <Panel>
          <View style={styles.handoffBody}>
            <Text style={styles.handoffText}>
              {t('space.trash.confirmPurgeTitle', 'Permanently remove "{name}"?', { name: confirmPurge.name })}{' '}
              {t('space.trash.confirmPurgeHelpShort', 'This cannot be undone.')}
            </Text>
            <View style={styles.undoActions}>
              <Button size="sm" variant="ghost" disabled={busyEntryId === confirmPurge.entryId} onPress={onCancelPurge}>
                {t('space.ui.cancel', 'Cancel')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={busyEntryId === confirmPurge.entryId}
                onPress={() => onConfirmPurge(confirmPurge)}
              >
                {t('space.trash.purge', 'Permanently remove')}
              </Button>
            </View>
          </View>
        </Panel>
      ) : null}
      <Panel>
        {entries.length === 0 ? (
          <ListRow title={t('space.trash.empty', 'Recently deleted is empty')} />
        ) : (
          entries.map((entry) => {
            const busy = busyEntryId === entry.entryId;
            return (
              <View key={entry.entryId} style={styles.trashItem}>
                <Text style={styles.trashTitle}>{entry.name}</Text>
                <Text style={styles.subtitle}>
                  {entry.kind === 'space'
                    ? t('space.trash.spaceMeta', 'Space · {count} files', { count: entry.itemCount })
                    : entry.spaceLabel}
                </Text>
                <View style={styles.undoActions}>
                  <Button size="sm" variant="outline" disabled={busy} onPress={() => onRestore(entry, false)}>
                    {t('space.trash.restore', 'Restore')}
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      accessibilityLabel={t('space.ui.moreActions', 'More actions')}
                    >
                      {t('space.ui.more', 'More')}
                    </DropdownMenuTrigger>
                    <DropdownMenuContent>
                      <DropdownMenuItem variant="destructive" onSelect={() => onRequestPurge(entry)}>
                        {t('space.trash.purge', 'Permanently remove')}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </View>
              </View>
            );
          })
        )}
      </Panel>
    </ScrollView>
  );
}

/** A `space:<id>/<path>` item opens that file; another item reseeds the page. */
export function SpaceHostPage(props: WebPluginSlotProps) {
  return (
    <SpaceHostPageBody
      {...props}
      key={`${props.spaceTransport?.hostId ?? 'unbound'}:${props.pageItemId ?? ''}`}
      initial={parseSpaceReference(props.pageItemId ?? '')}
    />
  );
}

function SpaceHostPageBody({ initial, ...props }: WebPluginSlotProps & { initial?: { space: string; path: string } }) {
  const t = useT();
  const { spaceTransport } = props;
  const hostId = spaceTransport?.hostId ?? 'local';
  const [space, setSpace] = useState(initial?.space ?? PERSONAL.id);
  const { spaces, listing, trash, retry } = useSpace(space, props.spaceTransport);
  const [path, setPath] = useState(initial?.path);
  const [viewMode, setViewMode] = useState<'pages' | 'files'>('pages');
  const [editSheetOpen, setEditSheetOpen] = useState(false);
  const [templateSheetOpen, setTemplateSheetOpen] = useState(false);
  const [nameSheetMode, setNameSheetMode] = useState<'createSpace' | 'renamePage' | undefined>();
  const [nameSheetBusy, setNameSheetBusy] = useState(false);
  const [nameSheetError, setNameSheetError] = useState<string | undefined>();
  const [deleteConfirm, setDeleteConfirm] = useState<
    { kind: 'item'; path: string; dirty: boolean } | { kind: 'space'; dirty: boolean } | undefined
  >();
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>();
  const [creatingPage, setCreatingPage] = useState(false);
  const creatingPageRef = useRef(false);
  const recoveryInFlightRef = useRef(false);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const forceFreshLoadRef = useRef(false);
  const [draftReloadTick, setDraftReloadTick] = useState(0);
  const [showTrash, setShowTrash] = useState(false);
  const [trashBusyId, setTrashBusyId] = useState<string | undefined>();
  const [trashError, setTrashError] = useState<string | undefined>();
  const [confirmPurge, setConfirmPurge] = useState<SpaceTrashEntry | undefined>();
  const [collisionEntry, setCollisionEntry] = useState<SpaceTrashEntry | undefined>();
  const [undoBanner, setUndoBanner] = useState<NativeSpaceUndoBanner | undefined>();
  const [handoffBanner, setHandoffBanner] = useState<NativeSpaceHandoffBanner | undefined>();

  const item: FileItem | undefined = listing?.items.find((entry) => entry.path === path);
  const itemRevision = item ? spaceRevisionKey(item.modifiedAt, item.size) : undefined;
  const itemRevisionRef = useRef(itemRevision);
  useEffect(() => {
    itemRevisionRef.current = itemRevision;
  }, [itemRevision]);

  const currentSpace = spaces.find((entry) => entry.id === space);
  const currentSpaceLabel = spaceLabel(space, currentSpace?.label, t);
  const canWrite = currentSpace?.capabilities?.writeFiles ?? space === 'personal';
  const canDelete = currentSpace?.capabilities?.deleteFiles ?? space === 'personal';

  const draftState = useSyncExternalStore(subscribeSpacePageDraft, getSpacePageDraftState);
  const currentDraft = path ? getSpaceDraft(draftState, hostId, space, path) : undefined;
  const currentDraftKey = path ? spaceDraftKey(hostId, space, path) : undefined;
  const isSelectedMarkdown = Boolean(path && isMarkdownPagePath(path));

  const spaceHasDirtyDrafts = Object.values(draftState.entries).some(
    (entry) => entry.hostId === hostId && entry.spaceId === space && isSpaceDraftDirty(entry),
  );

  const currentPageHasChildFolder = useMemo(() => {
    if (!path || !isMarkdownPagePath(path)) return false;
    const targetFolder = subpageFolderForPage(path, listing?.folders ?? [])
      .normalize('NFC')
      .toLowerCase();
    return (listing?.folders ?? []).some((f) => f.path.normalize('NFC').toLowerCase() === targetFolder);
  }, [path, listing?.folders]);

  if (listing?.denied && (showTrash || nameSheetMode || deleteConfirm)) {
    setShowTrash(false);
    setNameSheetMode(undefined);
    setDeleteConfirm(undefined);
  }

  useEffect(() => {
    if (!listing?.denied) return;
    if (currentDraftKey && isSpaceDraftDirty(spacePageDraftStore.state.entries[currentDraftKey])) {
      markDraftAccessState(spacePageDraftStore, currentDraftKey, 'denied');
    }
  }, [listing?.denied, currentDraftKey]);

  // Load exact-byte UTF-8 text + SHA-256 for selected Markdown page.
  useEffect(() => {
    if (!path || !isSelectedMarkdown || listing?.denied) return;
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
    const {
      key: draftKey,
      generation,
      hasUnsavedDraft,
    } = beginDraftLoad(spacePageDraftStore, {
      hostId,
      spaceId: space,
      path,
      revision: itemRevisionRef.current,
      forceFresh,
    });
    const existing = spacePageDraftStore.state.entries[draftKey];
    if (!forceFresh && hasUnsavedDraft && existing?.baseSha256) return;
    const controller = new AbortController();
    void readSpaceText(space, path, controller.signal, spaceTransport)
      .then((doc) => {
        if (controller.signal.aborted) return;
        completeDraftLoad(spacePageDraftStore, draftKey, generation, {
          text: doc.text,
          baseSha256: doc.baseSha256,
          revision: itemRevisionRef.current,
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const apiErr = error instanceof SpaceApiError ? error : undefined;
        failDraftLoad(spacePageDraftStore, draftKey, generation, {
          status: apiErr?.status,
          code: apiErr?.code,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    return () => controller.abort();
  }, [hostId, space, path, isSelectedMarkdown, listing?.denied, spaceTransport, draftReloadTick]);

  // F10: Reconcile live listing poll revisions against the active Markdown draft on fresh listings.
  const reconciledRef = useRef<{ scope: string; version: number }>({ scope: '', version: 0 });
  useEffect(() => {
    const scopeKey = `${hostId}\0${space}\0${path ?? ''}`;
    const version = listing?.version ?? 0;
    if (reconciledRef.current.scope !== scopeKey) {
      reconciledRef.current = { scope: scopeKey, version };
      return;
    }
    if (!path || !isSelectedMarkdown || listing?.denied || listing?.error || !currentDraftKey) return;
    if (version === 0 || version === reconciledRef.current.version) return;
    const firstListing = reconciledRef.current.version === 0;
    reconciledRef.current = { scope: scopeKey, version };
    // A first successful listing does not imply the directly opened file changed.
    if (firstListing && itemRevision !== undefined) return;
    const action = reconcileListingRevision(spacePageDraftStore, currentDraftKey, itemRevision);
    if (action === 'reload') {
      queueMicrotask(() => setDraftReloadTick((v) => v + 1));
    }
  }, [
    hostId,
    space,
    path,
    isSelectedMarkdown,
    listing?.denied,
    listing?.error,
    listing?.version,
    currentDraftKey,
    itemRevision,
  ]);

  const handleSaveDraft = async (): Promise<boolean> => {
    if (!path || !currentDraftKey) return false;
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
      const nextSha = await sha256Hex(new TextEncoder().encode(started.text));
      const nextRev = spaceRevisionKey(result.modifiedAt, result.size);
      const { hasNewerEdits } = completeDraftSave(
        spacePageDraftStore,
        currentDraftKey,
        started.generation,
        started.submittedVersion,
        { savedText: started.text, sha256: nextSha, revision: nextRev },
      );
      retry();
      return !hasNewerEdits;
    } catch (error) {
      const apiErr = error instanceof SpaceApiError ? error : undefined;
      failDraftSave(spacePageDraftStore, currentDraftKey, started.generation, {
        status: apiErr?.status,
        code: apiErr?.code,
        message: error instanceof Error ? error.message : String(error),
      });
      if (isReadOnlyError(error) || error instanceof SpaceDenied) {
        retry();
      }
      return false;
    }
  };

  const handleCreatePage = async (parentFolder?: string) => {
    if (creatingPageRef.current) return;
    creatingPageRef.current = true;
    setCreatingPage(true);
    try {
      const existingFiles = (listing?.items ?? []).map((entry) => entry.path);
      const existingFolders = (listing?.folders ?? []).map((entry) => entry.path);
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
          setPath(candidate);
          setEditSheetOpen(true);
          retry();
          return;
        } catch (error) {
          const apiErr = error instanceof SpaceApiError ? error : undefined;
          if (apiErr?.code === 'exists' || apiErr?.status === 409) continue;
          setHandoffBanner({
            kind: 'failed',
            message: t('space.error.fileWrite', 'File could not be saved.'),
          });
          return;
        }
      }
      setHandoffBanner({
        kind: 'failed',
        message: t('space.pages.createExhausted', 'Could not find an unused page name.'),
      });
    } finally {
      creatingPageRef.current = false;
      setCreatingPage(false);
    }
  };

  const handleReloadLatest = async () => {
    if (!path || !currentDraftKey || recoveryInFlightRef.current) return;
    const before = spacePageDraftStore.state.entries[currentDraftKey];
    if (!before) return;
    const capturedGen = before.activationGeneration;
    const capturedVersion = before.draftVersion;
    recoveryInFlightRef.current = true;
    setRecoveryBusy(true);
    try {
      const doc = await readSpaceText(space, path, new AbortController().signal, spaceTransport);
      const latest = spacePageDraftStore.state.entries[currentDraftKey];
      if (!latest || latest.activationGeneration !== capturedGen || latest.draftVersion !== capturedVersion) return;
      reloadDraftFromRemote(spacePageDraftStore, currentDraftKey, {
        text: doc.text,
        baseSha256: doc.baseSha256,
        revision: item ? spaceRevisionKey(item.modifiedAt, item.size) : undefined,
      });
    } catch (error) {
      emitSpaceWarning('[po-space] Reload latest failed:', error);
      setHandoffBanner({ kind: 'failed', message: t('space.error.fileRead', 'This file could not be read.') });
    } finally {
      recoveryInFlightRef.current = false;
      setRecoveryBusy(false);
    }
  };

  const handleKeepMine = async () => {
    if (!path || !currentDraftKey || recoveryInFlightRef.current) return;
    const before = spacePageDraftStore.state.entries[currentDraftKey];
    if (!before) return;
    const capturedGen = before.activationGeneration;
    const capturedVersion = before.draftVersion;
    recoveryInFlightRef.current = true;
    setRecoveryBusy(true);
    try {
      const latest = await readSpaceText(space, path, new AbortController().signal, spaceTransport);
      const entry = spacePageDraftStore.state.entries[currentDraftKey];
      if (!entry || entry.activationGeneration !== capturedGen || entry.draftVersion !== capturedVersion) return;
      rebaseDraftForKeepMine(spacePageDraftStore, currentDraftKey, {
        baseSha256: latest.baseSha256,
        revision: item ? spaceRevisionKey(item.modifiedAt, item.size) : undefined,
      });
      await handleSaveDraft();
    } catch (error) {
      emitSpaceWarning('[po-space] Keep local draft failed:', error);
      setHandoffBanner({ kind: 'failed', message: t('space.error.fileWrite', 'File could not be saved.') });
    } finally {
      recoveryInFlightRef.current = false;
      setRecoveryBusy(false);
    }
  };

  const handleSaveAsCopy = async (): Promise<boolean> => {
    if (!path || !currentDraft || recoveryInFlightRef.current) return false;
    const capturedGen = currentDraft.activationGeneration;
    const capturedVersion = currentDraft.draftVersion;
    const capturedText = currentDraft.text;
    recoveryInFlightRef.current = true;
    setRecoveryBusy(true);
    try {
      const existingFiles = (listing?.items ?? []).map((entry) => entry.path);
      const existingFolders = (listing?.folders ?? []).map((entry) => entry.path);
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
          const sha = await sha256Hex(new TextEncoder().encode(capturedText));
          seedCreatedDraft(spacePageDraftStore, {
            hostId,
            spaceId: space,
            path: copyPath,
            text: capturedText,
            baseSha256: sha,
            revision: spaceRevisionKey(result.modifiedAt, result.size),
          });
          const latest = currentDraftKey ? spacePageDraftStore.state.entries[currentDraftKey] : undefined;
          if (
            currentDraftKey &&
            latest &&
            latest.activationGeneration === capturedGen &&
            latest.draftVersion === capturedVersion
          ) {
            discardDraft(spacePageDraftStore, currentDraftKey);
          }
          setPath(copyPath);
          retry();
          return true;
        } catch (error) {
          const apiErr = error instanceof SpaceApiError ? error : undefined;
          if (apiErr?.code === 'exists' || apiErr?.status === 409) continue;
          setHandoffBanner({ kind: 'failed', message: t('space.error.fileWrite', 'File could not be saved.') });
          return false;
        }
      }
      setHandoffBanner({
        kind: 'failed',
        message: t('space.pages.copyExhausted', 'Could not find an unused copy name.'),
      });
      return false;
    } finally {
      recoveryInFlightRef.current = false;
      setRecoveryBusy(false);
    }
  };

  const handleRecreateHere = async (): Promise<boolean> => {
    if (!path || !currentDraft || recoveryInFlightRef.current) return false;
    const capturedGen = currentDraft.activationGeneration;
    const capturedVersion = currentDraft.draftVersion;
    const capturedText = currentDraft.text;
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
      const latest = currentDraftKey ? spacePageDraftStore.state.entries[currentDraftKey] : undefined;
      if (latest && (latest.activationGeneration !== capturedGen || latest.draftVersion !== capturedVersion)) {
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
      });
      retry();
      return true;
    } catch (error) {
      emitSpaceWarning('[po-space] Recreate file failed:', error);
      setHandoffBanner({ kind: 'failed', message: t('space.error.fileWrite', 'File could not be saved.') });
      return false;
    } finally {
      recoveryInFlightRef.current = false;
      setRecoveryBusy(false);
    }
  };

  const handleRetryAccess = () => {
    forceFreshLoadRef.current = true;
    retry();
    setDraftReloadTick((v) => v + 1);
  };

  const handleConfirmDelete = async () => {
    if (!deleteConfirm) return;
    setDeleteBusy(true);
    setDeleteError(undefined);
    try {
      if (deleteConfirm.kind === 'space') {
        const entry = await deleteCustomSpace(
          space,
          listing?.inventoryDigest,
          new AbortController().signal,
          props.spaceTransport,
        );
        for (const entryDraft of Object.values(spacePageDraftStore.state.entries)) {
          if (entryDraft.hostId === hostId && entryDraft.spaceId === space) {
            clearDraft(spacePageDraftStore, entryDraft.key);
          }
        }
        setDeleteConfirm(undefined);
        setPath(undefined);
        setSpace(PERSONAL.id);
        setUndoBanner({ hostId: props.spaceTransport?.hostId ?? 'local', entry });
        retry();
      } else {
        const entry = await deleteSpaceEntry(
          space,
          deleteConfirm.path,
          listing?.inventoryDigest,
          new AbortController().signal,
          props.spaceTransport,
        );
        clearDraft(spacePageDraftStore, spaceDraftKey(hostId, space, deleteConfirm.path));
        setEditSheetOpen(false);
        setDeleteConfirm(undefined);
        setPath(undefined);
        setUndoBanner({ hostId: props.spaceTransport?.hostId ?? 'local', entry });
        retry();
      }
    } catch (error) {
      emitSpaceWarning('[po-space] Delete failed:', error);
      setDeleteError(t('space.error.entryDelete', 'Item could not be deleted.'));
    } finally {
      setDeleteBusy(false);
    }
  };

  if (showTrash) {
    return (
      <SpaceHostTrashView
        entries={trash}
        collisionEntry={collisionEntry}
        confirmPurge={confirmPurge}
        busyEntryId={trashBusyId}
        error={trashError}
        onClose={() => {
          setShowTrash(false);
          setTrashError(undefined);
        }}
        onRestore={(entry, renameOnConflict) => {
          setTrashBusyId(entry.entryId);
          setTrashError(undefined);
          void restoreSpaceTrash(
            entry.entryId,
            renameOnConflict ? { renameOnConflict: true } : undefined,
            new AbortController().signal,
            props.spaceTransport,
          )
            .then((restored) => {
              if (renameOnConflict) setCollisionEntry(undefined);
              if (restored.restoredKind === 'space') setSpace(restored.spaceId);
              retry();
            })
            .catch((err: unknown) => {
              if (err instanceof SpaceDenied) {
                setShowTrash(false);
                retry();
                return;
              }
              if (!renameOnConflict && (err as { status?: number })?.status === 409) {
                setCollisionEntry(entry);
              } else {
                setTrashError(t('space.error.trashRestore', 'Item could not be restored.'));
              }
            })
            .finally(() => setTrashBusyId(undefined));
        }}
        onRequestPurge={setConfirmPurge}
        onCancelPurge={() => setConfirmPurge(undefined)}
        onConfirmPurge={(entry) => {
          setTrashBusyId(entry.entryId);
          setTrashError(undefined);
          void purgeSpaceTrash(entry.entryId, new AbortController().signal, props.spaceTransport)
            .then(() => {
              setConfirmPurge(undefined);
              retry();
            })
            .catch((err: unknown) => {
              if (err instanceof SpaceDenied) {
                setShowTrash(false);
                retry();
                return;
              }
              setTrashError(t('space.error.trashPurge', 'Item could not be permanently removed.'));
            })
            .finally(() => setTrashBusyId(undefined));
        }}
      />
    );
  }

  const deleteSheet = (
    <SpaceConfirmDeleteSheet
      open={deleteConfirm !== undefined}
      title={
        deleteConfirm?.dirty
          ? t('space.guard.dirtyDeleteTitle', 'Delete "{name}" with unsaved edits?', {
              name:
                deleteConfirm.kind === 'space'
                  ? currentSpaceLabel
                  : (deleteConfirm.path.split('/').at(-1) ?? deleteConfirm.path),
            })
          : deleteConfirm?.kind === 'space'
            ? t('space.dialog.deleteSpaceTitle', 'Delete "{name}"?', { name: currentSpaceLabel })
            : t('space.dialog.deleteItemTitle', 'Delete "{name}"?', {
                name: deleteConfirm?.path.split('/').at(-1) ?? deleteConfirm?.path ?? '',
              })
      }
      description={
        deleteConfirm?.dirty
          ? t(
              'space.guard.dirtyDeleteHelp',
              'Trash and Undo only restore the last saved version. Your unsaved edits will be lost.',
            )
          : deleteConfirm?.kind === 'space'
            ? t(
                'space.dialog.deleteSpaceHelp',
                'Moves this custom space and its files to Recently deleted. You can undo or restore it with its original @space: id.',
              )
            : t('space.dialog.deleteItemHelp', 'Moves this item to Recently deleted. You can undo or restore it later.')
      }
      cancelLabel={deleteConfirm?.dirty ? t('space.guard.keepEditing', 'Keep editing') : t('space.ui.cancel', 'Cancel')}
      confirmLabel={
        deleteConfirm?.dirty
          ? t('space.guard.discardAndDelete', 'Discard edits & delete')
          : deleteConfirm?.kind === 'space'
            ? t('space.ui.deleteSpace', 'Delete space')
            : t('space.ui.delete', 'Delete')
      }
      busy={deleteBusy}
      error={deleteError}
      onCancel={() => {
        setDeleteConfirm(undefined);
        setDeleteError(undefined);
      }}
      onConfirm={() => void handleConfirmDelete()}
    />
  );

  const nameSheet = (
    <SpaceNameSheet
      open={nameSheetMode !== undefined}
      title={
        nameSheetMode === 'renamePage'
          ? t('space.dialog.renamePage', 'Rename page')
          : t('space.dialog.createSpace', 'New space')
      }
      placeholder={
        nameSheetMode === 'renamePage'
          ? t('space.editor.titleLabel', 'Page title')
          : t('space.dialog.spaceNamePlaceholder', 'e.g. Product Specs')
      }
      submitLabel={
        nameSheetMode === 'renamePage' ? t('space.ui.rename', 'Rename') : t('space.ui.create', 'Create space')
      }
      initialValue={nameSheetMode === 'renamePage' && path ? pageTitleFromPath(path) : ''}
      busy={nameSheetBusy}
      error={nameSheetError}
      onClose={() => {
        setNameSheetMode(undefined);
        setNameSheetError(undefined);
      }}
      onSubmit={async (trimmed) => {
        setNameSheetBusy(true);
        setNameSheetError(undefined);
        try {
          if (nameSheetMode === 'createSpace') {
            const created = await createCustomSpace(trimmed, new AbortController().signal, props.spaceTransport);
            setNameSheetMode(undefined);
            setSpace(created.id);
            setPath(undefined);
            retry();
          } else if (nameSheetMode === 'renamePage' && path) {
            const toPath = sanitizePageTitleToPath(trimmed, parentDirectoryOf(path));
            if (toPath && toPath !== path) {
              await renameSpaceEntry(space, path, toPath, new AbortController().signal, spaceTransport);
              if (currentDraftKey) clearDraft(spacePageDraftStore, currentDraftKey);
              setPath(toPath);
              retry();
            }
            setNameSheetMode(undefined);
          }
        } catch (error) {
          emitSpaceWarning('[po-space] Name submission failed:', nameSheetMode, error);
          setNameSheetError(
            nameSheetMode === 'renamePage'
              ? t('space.error.entryRename', 'Item could not be renamed.')
              : t('space.error.spaceCreate', 'Space could not be created.'),
          );
        } finally {
          setNameSheetBusy(false);
        }
      }}
    />
  );

  if (path !== undefined && !listing?.denied) {
    const deleteCurrent = canDelete
      ? () => {
          setDeleteError(undefined);
          setDeleteConfirm({ kind: 'item', path, dirty: isSpaceDraftDirty(currentDraft) });
        }
      : undefined;

    if (isSelectedMarkdown && viewMode === 'pages') {
      return (
        <>
          <SpaceHostPageReaderView
            space={space}
            spaceLabel={currentSpaceLabel}
            path={path}
            draft={currentDraft}
            canWrite={canWrite}
            canDelete={canDelete}
            hasChildFolder={currentPageHasChildFolder}
            onBack={() => setPath(undefined)}
            onEdit={() => setEditSheetOpen(true)}
            onAddSubpage={() => void handleCreatePage(subpageFolderForPage(path, listing?.folders ?? []))}
            onRenamePage={() => {
              setNameSheetError(undefined);
              setNameSheetMode('renamePage');
            }}
            onDelete={deleteCurrent}
            onRetry={() => setDraftReloadTick((v) => v + 1)}
            fallbackViewer={
              <FileViewer
                key={`${props.spaceTransport?.hostId ?? 'unbound'}:${space}:${path}`}
                path={path}
                item={item}
                scopeKey={`space:${space}`}
                loadPreview={(signal) => fetchSpacePreview(space, path, signal, props.spaceTransport)}
                loadMedia={(signal) => fetchSpaceMedia(space, path, signal, props.spaceTransport)}
                prepareSave={(signal) => prepareSpaceSave(space, path, signal, props.spaceTransport)}
                nativeSaveFile={props.nativeSaveFile}
                renderFilePreview={props.renderFilePreview}
                renderMediaPreview={props.renderMediaPreview}
                setTabHeader={props.setTabHeader}
                onOpenPath={setPath}
              />
            }
          />
          <SpaceHostEditSheet
            open={editSheetOpen}
            path={path}
            draft={currentDraft}
            recoveryBusy={recoveryBusy}
            onClose={() => setEditSheetOpen(false)}
            onChangeText={(nextText) => {
              if (currentDraftKey) editDraftText(spacePageDraftStore, currentDraftKey, nextText);
            }}
            onSave={handleSaveDraft}
            onReloadLatest={() => void handleReloadLatest()}
            onKeepMine={() => void handleKeepMine()}
            onSaveAsCopy={handleSaveAsCopy}
            onRecreateHere={handleRecreateHere}
            onDiscard={() => {
              const wasConflict = currentDraft?.status === 'conflict';
              if (currentDraftKey) discardDraft(spacePageDraftStore, currentDraftKey);
              if (wasConflict) {
                forceFreshLoadRef.current = true;
                setDraftReloadTick((v) => v + 1);
              }
            }}
            onRetryAccess={handleRetryAccess}
          />
          {nameSheet}
          {deleteSheet}
        </>
      );
    }

    return (
      <>
        <SpaceHostPreviewView
          key={`${props.spaceTransport?.hostId ?? 'unbound'}:${space}:${path}`}
          label={currentSpaceLabel}
          onBack={() => setPath(undefined)}
          onDelete={deleteCurrent}
          path={path}
          item={item}
          scopeKey={`space:${space}`}
          loadPreview={(signal) => fetchSpacePreview(space, path, signal, props.spaceTransport)}
          loadMedia={(signal) => fetchSpaceMedia(space, path, signal, props.spaceTransport)}
          prepareSave={(signal) => prepareSpaceSave(space, path, signal, props.spaceTransport)}
          nativeSaveFile={props.nativeSaveFile}
          renderFilePreview={props.renderFilePreview}
          renderMediaPreview={props.renderMediaPreview}
          setTabHeader={props.setTabHeader}
          onOpenPath={setPath}
        />
        {deleteSheet}
      </>
    );
  }

  return (
    <>
      <SpaceHostPageView
        spaces={spaces}
        space={space}
        onSpaceChange={(next) => {
          setSpace(next);
          setPath(undefined);
        }}
        hostLabel={props.spaceTransport?.hostLabel}
        pageHosts={props.pageHosts}
        activeHostId={props.spaceTransport?.hostId}
        onSwitchHost={props.switchHostPage}
        listing={listing}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        trashCount={trash.length}
        onOpenTrash={() => {
          setTrashError(undefined);
          setShowTrash(true);
        }}
        onCreatePage={(parentFolder) => void handleCreatePage(parentFolder)}
        creatingPage={creatingPage}
        onOpenTemplates={canWrite && props.spaceTransport ? () => setTemplateSheetOpen(true) : undefined}
        onCreateSpace={() => {
          setNameSheetError(undefined);
          setNameSheetMode('createSpace');
        }}
        onDeleteSpace={
          currentSpace?.capabilities?.deleteSpace
            ? () => {
                setDeleteError(undefined);
                setDeleteConfirm({ kind: 'space', dirty: spaceHasDirtyDrafts });
              }
            : undefined
        }
        onRetry={retry}
        onOpen={(openedPath) => setPath(openedPath)}
        undoBanner={undoBanner}
        onUndoDelete={(entry) => {
          void restoreSpaceTrash(entry.entryId, undefined, new AbortController().signal, props.spaceTransport)
            .then((restored) => {
              setUndoBanner(undefined);
              if (restored.restoredKind === 'space') setSpace(restored.spaceId);
              retry();
            })
            .catch((err: unknown) => {
              if ((err as { status?: number })?.status === 409) {
                setCollisionEntry(entry);
                setShowTrash(true);
              } else {
                setHandoffBanner({
                  kind: 'failed',
                  message: t('space.error.trashRestore', 'Item could not be restored.'),
                });
              }
            });
        }}
        onDismissUndo={() => setUndoBanner(undefined)}
        handoffBanner={handoffBanner}
        onOpenCreatedSession={(createdId) => props.openSession?.(createdId)}
        onDismissHandoff={() => setHandoffBanner(undefined)}
      />
      {templateSheetOpen && !listing?.denied ? (
        <SpaceHostTemplateSheet
          key={space}
          space={space}
          transport={props.spaceTransport}
          onClose={() => setTemplateSheetOpen(false)}
          onCreated={(createdPath) => {
            setTemplateSheetOpen(false);
            setPath(createdPath);
            retry();
          }}
        />
      ) : null}
      {nameSheet}
      {deleteSheet}
    </>
  );
}

/** One space file opened from a transcript, as a transient tab (session-scoped via origin-bound transport). */
export function SpaceFileTab({ space, path, ...props }: WebPluginSlotProps & { space: string; path: string }) {
  const t = useT();
  const [opened, setOpened] = useState(path);
  const [notice, setNotice] = useState<string | undefined>();
  const canEdit = Boolean(props.sessionId && props.openSpaceItemInSession);
  const originHostId = props.spaceTransport?.hostId;
  const canOpenInSpace = Boolean(props.openPage && originHostId);
  const handleOpenInSpace = () => {
    if (!props.openPage || !originHostId) return;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(originHostId);
    props.openPage(isUuid ? `${originHostId}/space` : 'space', spaceReference(space, opened));
  };

  return (
    <View style={styles.screen}>
      {notice ? (
        <View style={styles.noticeBar}>
          <Text style={styles.undoText}>{notice}</Text>
        </View>
      ) : null}
      {canEdit || canOpenInSpace ? (
        <View style={styles.previewActions}>
          <View style={styles.undoActions}>
            {canEdit ? (
              <Button
                size="sm"
                variant="primary"
                onPress={() => {
                  void props.openSpaceItemInSession!({
                    hostId: props.spaceTransport?.hostId,
                    spaceId: space,
                    path: opened,
                    sessionId: props.sessionId!,
                  }).then((outcome) => {
                    if (outcome.outcome !== 'editor') {
                      setNotice(outcome.reason ?? t('space.handoff.previewOnly', 'Opened as preview only.'));
                    }
                  });
                }}
              >
                {t('space.ui.editInSession', 'Edit in this session')}
              </Button>
            ) : null}
            {canOpenInSpace ? (
              <Button size="sm" variant="outline" onPress={handleOpenInSpace}>
                {t('space.ui.openInSpace', 'Open in Space')}
              </Button>
            ) : null}
          </View>
        </View>
      ) : null}
      <FileViewer
        key={`${props.spaceTransport?.hostId ?? 'unbound'}:${props.sessionId ?? 'host'}:${space}:${opened}`}
        path={opened}
        scopeKey={`space:${space}`}
        loadPreview={(signal) => fetchSpacePreview(space, opened, signal, props.spaceTransport, props.sessionId)}
        loadMedia={(signal) => fetchSpaceMedia(space, opened, signal, props.spaceTransport, props.sessionId)}
        prepareSave={(signal) => prepareSpaceSave(space, opened, signal, props.spaceTransport, props.sessionId)}
        nativeSaveFile={props.nativeSaveFile}
        renderFilePreview={props.renderFilePreview}
        renderMediaPreview={props.renderMediaPreview}
        setTabHeader={props.setTabHeader}
        onOpenPath={setOpened}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1 },
  content: { padding: theme.spacing(4), gap: theme.spacing(3) },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(2) },
  headerTitleCol: { flex: 1, gap: theme.spacing(1) },
  controlsRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(2) },
  filterRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  filterInput: { flex: 1 },
  footerRow: { paddingTop: theme.spacing(1) },
  centeredBody: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: theme.spacing(4) },
  refRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(2) },
  refText: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    color: theme.colors.dim,
  },
  sheetTitleRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  sheetFooterEnd: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: theme.spacing(2),
    width: '100%',
  },
  sheetFooterBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    width: '100%',
  },
  conflictStrip: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['edge-yellow'],
    backgroundColor: theme.colors['tint-yellow'],
    padding: theme.spacing(3),
  },
  errorStrip: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['edge-red'],
    backgroundColor: theme.colors['tint-red'],
    padding: theme.spacing(3),
  },
  neutralStrip: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
    padding: theme.spacing(3),
  },
  noticeText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    color: theme.colors.text,
  },
  errorText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    color: theme.colors.red,
  },
  trashItem: {
    padding: theme.spacing(3),
    gap: theme.spacing(2),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  trashTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: '500',
    color: theme.colors.hi,
  },
  spaces: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xl'],
    fontWeight: '600',
    color: theme.colors.hi,
  },
  subtitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    color: theme.colors.dim,
  },
  previewActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
    gap: theme.spacing(2),
  },
  undoBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3),
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
    gap: theme.spacing(2),
  },
  noticeBar: {
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  undoText: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    color: theme.colors.text,
  },
  undoActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  handoffBody: {
    padding: theme.spacing(3),
    gap: theme.spacing(2),
  },
  handoffText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.text,
  },
  pagesSection: {
    gap: theme.spacing(3),
  },
  treeRow: {
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  sheetBodyContent: {
    gap: theme.spacing(3),
    paddingBottom: theme.spacing(4),
  },
}));
