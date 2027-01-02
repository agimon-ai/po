import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  ArrowUpRightIcon,
  Button,
  FileList,
  fileTree,
  filterFiles,
  FolderIcon,
  fontOf,
  ImageIcon,
  InfoStrip,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  sortFiles,
  useBoundedFileSave,
  type FileKind,
  type FileModified,
  type FileSort,
  type FileSortDirection,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Image, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { TEMPORARY_ARTIFACT_PREFIX } from '../../../../../constants/artifacts';
import type { ArtifactItem, ArtifactScope } from '../../../../../types/artifacts';
import { artifactSourceSlot } from '../../../../../types/artifactSource';
import { artifactActionKey } from '../_lib/apiContracts';
import { artifactListCopy, moveFailureCopy, moveNoticeCopy } from '../_lib/artifactPreviewState';
import {
  fetchArtifactMedia,
  moveArtifactToSpace,
  prepareArtifactSave,
  refreshArtifacts,
} from '../_lib/artifactsApi.native';
import {
  nativeArtifactBrowse,
  selectNativeArtifactBrowse,
  setNativeArtifactScrollAnchor,
  updateNativeArtifactBrowse,
} from '../_lib/artifactsBrowseStore.native';
import {
  claimTemporaryArtifacts,
  groupArtifactSources,
  initialArtifactSource,
  isTemporaryArtifactPath,
  matchesArtifactQuery,
} from '../_lib/artifactSources';
import {
  artifactLayout,
  artifactMoveNotice,
  artifactPendingMoves,
  artifacts,
  artifactSeen,
  markAllArtifactsViewed,
  markArtifactViewed,
  setArtifactMovePending,
  unviewedArtifactCount,
} from '../_lib/artifactsStore.native';
import { artifactStatus, LINKED_FOLDER, linkedFiles, moveTargets, scopedItems } from '../_lib/artifactView';
import { authorSourceAction } from '../_lib/authorSourceAction';
import { useArtifacts, useLinkedArtifacts, useTemporaryArtifacts } from './artifactHooks.native';
import { ArtifactMoveAction, artifactTab } from './ArtifactPanel.native';
import { ArtifactShareAction, useNativeArtifactActions } from './ArtifactShareAction.native';
import {
  ArtifactSourcesViewNative,
  LINKED_KEY,
  OTHER_KEY,
  RECENT_KEY,
  type NativeArtifactSourceSection,
} from './ArtifactSourcesView.native';

const TOUCH_TARGET_MIN = 44;

/** With Author installed, a file it can mark up opens in Author's canvas; it refuses the rest, which keep this viewer. */
function authorTab(props: WebPluginSlotProps, path: string) {
  if (props.sessionId === null) return undefined;
  const action = authorSourceAction(props);
  if (action === undefined || action === null) return undefined;
  const canvasTab = action.createCanvasTab?.({ sessionId: props.sessionId, path }, props.slotData);
  if (canvasTab !== undefined) return canvasTab;
  if (isTemporaryArtifactPath(path)) return undefined;
  try {
    return action.createTab({ sessionId: props.sessionId, path });
  } catch {
    return undefined;
  }
}

export function ArtifactsPanel(props: WebPluginSlotProps) {
  // Remount session-local controls synchronously, without flashing another session's selection.
  return <SessionArtifactsPanel key={props.sessionId} {...props} />;
}

function SessionArtifactsPanel(props: WebPluginSlotProps) {
  const t = useT();
  const { sessionId } = props;
  const [attempt, setAttempt] = useState(0);
  const snapshot = useArtifacts(sessionId, true, attempt);
  const { linked: linkedSnapshot, retry: retryLinked } = useLinkedArtifacts(sessionId);
  const fills = props.slotData?.(artifactSourceSlot) ?? [];
  const wantsTemporary = fills.some((fill) => fill.data.temporary === true);
  const temporarySnapshot = useTemporaryArtifacts(sessionId, wantsTemporary);

  const seenRecord = useSyncExternalStore(
    (listener) => {
      const subscription = artifactSeen.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    () => (sessionId === null ? undefined : artifactSeen.store.state[sessionId]),
  );
  const browse = useSyncExternalStore(
    (listener) => {
      const subscription = nativeArtifactBrowse.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    () => selectNativeArtifactBrowse(nativeArtifactBrowse.store.state, sessionId),
  );
  const actions = useNativeArtifactActions(sessionId);
  const unseen = unviewedArtifactCount(sessionId);
  const notice = useSyncExternalStore(
    (listener) => {
      const subscription = artifactMoveNotice.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    () => (sessionId === null ? null : artifactMoveNotice.select(artifactMoveNotice.store.state, sessionId)),
  );
  const layout = useSyncExternalStore(
    (listener) => {
      const subscription = artifactLayout.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    () => artifactLayout.store.state,
  );
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const subscription = artifacts.store.subscribe(() => setNow(Date.now()));
    return () => subscription.unsubscribe();
  }, []);

  const own = scopedItems(snapshot, 'artifacts');
  const targets = moveTargets(snapshot);
  const linked = linkedFiles(linkedSnapshot, props.slotData === undefined ? LINKED_FOLDER : undefined);

  const query = browse.searchQuery;
  const [type, setType] = useState<FileKind | 'any'>('any');
  const [modified, setModified] = useState<FileModified>('any');
  const [sort, setSort] = useState<FileSort>('name');
  const [direction, setDirection] = useState<FileSortDirection>('asc');
  const [selection, setSelection] = useState<string>();
  const [sourceActionItem, setSourceActionItem] = useState<ArtifactItem>();
  const [viewable, setViewable] = useState<readonly string[]>([]);

  const updateBrowse = (change: Partial<typeof browse>) => {
    if (sessionId !== null) updateNativeArtifactBrowse(sessionId, (current) => ({ ...current, ...change }));
  };

  const sources = [...fills]
    .sort((a, b) => a.order - b.order)
    .map((fill) => ({
      key: `${fill.pluginId}:${fill.id}`,
      folders: fill.data.folders,
      match: fill.data.match,
      omit: fill.data.omit,
      temporary: fill.data.temporary,
      fill,
    }));
  const grouped = groupArtifactSources(own, sources);
  const temporary = claimTemporaryArtifacts(temporarySnapshot?.items ?? [], sources);
  const matching = (list: readonly ArtifactItem[]) => list.filter((item) => matchesArtifactQuery(item, query));
  const sections: NativeArtifactSourceSection[] = [
    ...grouped.sections.map(({ source, items }, index) => ({
      key: source.key,
      label: source.fill.data.translateLabel?.(t) ?? source.fill.data.label,
      icon: source.fill.data.icon,
      panel: source.fill.data.panel,
      action: source.fill.data.action,
      items: matching([...items, ...temporary[index]!]),
    })),
    { key: OTHER_KEY, label: t('artifact.ui.files', 'Files'), icon: FolderIcon, items: matching(grouped.other) },
    ...(linked.items.length > 0
      ? [
          {
            key: LINKED_KEY,
            label: t('artifact.ui.linked', 'Linked'),
            icon: ArrowUpRightIcon,
            items: matching(linked.items),
            tracked: false as const,
          },
        ]
      : []),
  ];

  const openKey = initialArtifactSource(
    browse.sourceId,
    sections.map((section) => section.key),
  );
  const activeSourceKey = openKey ?? RECENT_KEY;

  const openPathInAuthor = (referencePath: string) => {
    if (sessionId === null) return;
    const opened = authorTab(props, referencePath) ?? props.fileTabFor?.(referencePath);
    if (opened !== undefined) props.openTransientTab(opened);
  };

  const openItem = (item: ArtifactItem, scope: ArtifactScope = 'artifacts') => {
    if (sessionId === null) return;
    setNativeArtifactScrollAnchor(sessionId, activeSourceKey, item.path);
    if (isTemporaryArtifactPath(item.path)) {
      const relative = item.path.slice(TEMPORARY_ARTIFACT_PREFIX.length);
      props.openTransientTab(authorTab(props, item.path) ?? artifactTab(sessionId, relative, 'temporary'));
      return;
    }
    if (scope === 'linked') {
      const wire = linked.wirePath(item.path) ?? item.path;
      props.openTransientTab(artifactTab(sessionId, wire, 'linked'));
      return;
    }
    props.openTransientTab(authorTab(props, `artifact:${item.path}`) ?? artifactTab(sessionId, item.path));
    markArtifactViewed(sessionId, item);
    updateBrowse({ openPath: item.path });
  };

  const renderCatchAll = (section: NativeArtifactSourceSection) => {
    const isLinkedSection = section.key === LINKED_KEY;
    const sectionItems = section.items;
    if (snapshot.loaded && selection && !sectionItems.some((item) => item.path === selection)) setSelection(undefined);
    const hasFilters = query !== '' || type !== 'any' || modified !== 'any';
    const visible = sortFiles(filterFiles(sectionItems, { query, type, modified }, now), sort, direction);
    return (
      <FileList
        label={section.label}
        emptyText={t('artifact.ui.nativeEmpty', 'Documents saved for this session will appear here.')}
        items={visible}
        loading={!snapshot.loaded}
        error={
          sessionId === null
            ? t('artifact.ui.unavailable', 'The session is unavailable.')
            : snapshot.errorState && artifactListCopy(snapshot.errorState, t)
        }
        onRetry={sessionId === null ? undefined : () => setAttempt((value) => value + 1)}
        onOpen={(path) => {
          const item = sectionItems.find((entry) => entry.path === path);
          if (item !== undefined) openItem(item, isLinkedSection ? 'linked' : 'artifacts');
        }}
        browser={{
          sheet: true,
          layout,
          onLayoutChange: (next) => {
            setViewable([]);
            artifactLayout.update(() => next);
          },
          query,
          onQueryChange: (next) => updateBrowse({ searchQuery: next }),
          type,
          onTypeChange: setType,
          modified,
          onModifiedChange: (value) => {
            setModified(value);
            setNow(Date.now());
          },
          sort,
          onSortChange: setSort,
          direction,
          onDirectionChange: setDirection,
          rows: fileTree(visible, (path) => hasFilters || browse.expandedFolders.includes(path)),
          onToggleDirectory: (path) => {
            const next = browse.expandedFolders.includes(path)
              ? browse.expandedFolders.filter((value) => value !== path)
              : [...browse.expandedFolders, path];
            updateBrowse({ expandedFolders: next });
          },
          selected: sectionItems.find((item) => item.path === selection),
          onSelect: (item) => setSelection(item.path),
          onCloseSelection: () => setSelection(undefined),
          renderSelectionActions: (item) => {
            if (sessionId === null) return null;
            const scope: ArtifactScope = isLinkedSection ? 'linked' : 'artifacts';
            const requestPath = isLinkedSection ? (linked.wirePath(item.path) ?? item.path) : item.path;
            return (
              <SelectionFileActions
                key={`${sessionId}:${scope}:${requestPath}`}
                sessionId={sessionId}
                path={requestPath}
                label={item.name}
                scope={scope}
                canShare={scope === 'artifacts' && actions.share}
                targets={scope === 'artifacts' ? targets : []}
                nativeSaveFile={props.nativeSaveFile}
                onMoved={() => setSelection(undefined)}
              />
            );
          },
          totalCount: sectionItems.length,
          onViewableImagesChange: setViewable,
          renderImage: (item, compact) => {
            const wire = isLinkedSection ? linked.wirePath(item.path) : undefined;
            const scope: ArtifactScope = isLinkedSection ? 'linked' : 'artifacts';
            return (
              <ArtifactThumbnail
                key={`${sessionId}:${item.path}:${item.modifiedAt}:${item.size}`}
                sessionId={sessionId}
                item={wire === undefined ? item : { ...item, path: wire }}
                scope={scope}
                compact={compact}
                active={item.path === selection || viewable.includes(item.path)}
              />
            );
          },
        }}
      />
    );
  };

  const sharedHeader = (
    <>
      {props.dockHeader}
      {notice ? (
        <InfoStrip
          message={moveNoticeCopy(notice, t)}
          actionLabel={props.openPage ? t('artifact.ui.openInSpace', 'Open in Space') : undefined}
          onAction={props.openPage ? () => props.openPage?.('space', notice.reference) : undefined}
          dismissLabel={t('artifact.ui.dismiss', 'Dismiss')}
          onDismiss={sessionId !== null ? () => artifactMoveNotice.update(sessionId, () => null) : undefined}
        />
      ) : null}
      {linkedSnapshot?.errorState ? (
        <InfoStrip
          message={t('artifact.ui.linkedFailed', "Files from linked sessions didn't load")}
          actionLabel={t('artifact.state.retry', 'Try again')}
          onAction={retryLinked}
        />
      ) : null}
      {snapshot.truncated || linkedSnapshot?.truncated ? (
        <InfoStrip
          message={t(
            'artifact.ui.incomplete',
            'Too many files to show them all. Search only covers the files listed here.',
          )}
        />
      ) : null}
    </>
  );

  // When a minimal caller omits `slotData`, render the direct FileList view for backward compatibility.
  if (props.slotData === undefined) {
    const fallbackItems = [...own, ...linked.items.filter((item) => !own.some((o) => o.path === item.path))];
    const fallbackSection: NativeArtifactSourceSection = {
      key: OTHER_KEY,
      label: t('artifact.ui.artifacts', 'Artifacts'),
      icon: FolderIcon,
      items: fallbackItems,
    };
    const isLinkedPath = (path: string) => !own.some((item) => item.path === path);
    if (snapshot.loaded && selection && !fallbackItems.some((item) => item.path === selection)) setSelection(undefined);
    const hasFilters = query !== '' || type !== 'any' || modified !== 'any';
    const visible = sortFiles(filterFiles(fallbackItems, { query, type, modified }, now), sort, direction);
    return (
      <FileList
        label={fallbackSection.label}
        emptyText={t('artifact.ui.nativeEmpty', 'Documents saved for this session will appear here.')}
        items={visible}
        loading={!snapshot.loaded}
        error={
          sessionId === null
            ? t('artifact.ui.unavailable', 'The session is unavailable.')
            : snapshot.errorState && artifactListCopy(snapshot.errorState, t)
        }
        onRetry={sessionId === null ? undefined : () => setAttempt((value) => value + 1)}
        onOpen={(path) => {
          const item = fallbackItems.find((entry) => entry.path === path);
          if (item !== undefined) openItem(item, isLinkedPath(path) ? 'linked' : 'artifacts');
        }}
        browser={{
          header: (
            <>
              {sharedHeader}
              {unseen > 0 && sessionId !== null ? (
                <Button
                  variant="ghost"
                  onPress={() => markAllArtifactsViewed(sessionId, snapshot.items)}
                  style={styles.minTouch}
                >
                  {t('artifact.ui.markAllViewed', 'Mark all viewed')}
                </Button>
              ) : null}
            </>
          ),
          sheet: true,
          layout,
          onLayoutChange: (next) => {
            setViewable([]);
            artifactLayout.update(() => next);
          },
          query,
          onQueryChange: (next) => updateBrowse({ searchQuery: next }),
          type,
          onTypeChange: setType,
          modified,
          onModifiedChange: (value) => {
            setModified(value);
            setNow(Date.now());
          },
          sort,
          onSortChange: setSort,
          direction,
          onDirectionChange: setDirection,
          rows: fileTree(visible, (path) => hasFilters || browse.expandedFolders.includes(path)),
          onToggleDirectory: (path) => {
            const next = browse.expandedFolders.includes(path)
              ? browse.expandedFolders.filter((value) => value !== path)
              : [...browse.expandedFolders, path];
            updateBrowse({ expandedFolders: next });
          },
          selected: fallbackItems.find((item) => item.path === selection),
          onSelect: (item) => setSelection(item.path),
          onCloseSelection: () => setSelection(undefined),
          renderSelectionActions: (item) => {
            if (sessionId === null) return null;
            const linkedItem = isLinkedPath(item.path);
            const scope: ArtifactScope = linkedItem ? 'linked' : 'artifacts';
            const requestPath = linkedItem ? (linked.wirePath(item.path) ?? item.path) : item.path;
            return (
              <SelectionFileActions
                key={`${sessionId}:${scope}:${requestPath}`}
                sessionId={sessionId}
                path={requestPath}
                label={item.name}
                scope={scope}
                canShare={scope === 'artifacts' && actions.share}
                targets={scope === 'artifacts' ? targets : []}
                nativeSaveFile={props.nativeSaveFile}
                onMoved={() => setSelection(undefined)}
              />
            );
          },
          totalCount: fallbackItems.length,
          onViewableImagesChange: setViewable,
          renderImage: (item, compact) => {
            const linkedItem = isLinkedPath(item.path);
            const wire = linkedItem ? linked.wirePath(item.path) : undefined;
            return (
              <ArtifactThumbnail
                key={`${sessionId}:${item.path}:${item.modifiedAt}:${item.size}`}
                sessionId={sessionId}
                item={wire === undefined ? item : { ...item, path: wire }}
                scope={linkedItem ? 'linked' : 'artifacts'}
                compact={compact}
                active={item.path === selection || viewable.includes(item.path)}
              />
            );
          },
        }}
      />
    );
  }

  return (
    <View style={styles.container}>
      <ArtifactSourcesViewNative
        sessionId={sessionId ?? ''}
        sections={sections}
        openKey={openKey}
        onOpenKeyChange={(nextKey) => updateBrowse({ sourceId: nextKey })}
        query={query}
        onQueryChange={(next) => updateBrowse({ searchQuery: next })}
        recentExpanded={browse.recentExpanded}
        onRecentExpandedChange={(expanded) => updateBrowse({ recentExpanded: expanded })}
        scrollAnchor={browse.scrollAnchorBySource[activeSourceKey]}
        onMarkAllViewed={
          unseen > 0 && sessionId !== null ? () => markAllArtifactsViewed(sessionId, snapshot.items) : undefined
        }
        loading={!snapshot.loaded}
        error={
          sessionId === null
            ? t('artifact.ui.unavailable', 'The session is unavailable.')
            : snapshot.errorState && artifactListCopy(snapshot.errorState, t)
        }
        onRetry={sessionId === null ? undefined : () => setAttempt((value) => value + 1)}
        header={sharedHeader}
        host={{
          now,
          openPath: browse.openPath,
          isFresh: (item) => !isTemporaryArtifactPath(item.path) && artifactStatus(item, seenRecord) !== 'viewed',
          open: (item) => openItem(item, openKey === LINKED_KEY ? 'linked' : 'artifacts'),
          openInAuthor: openPathInAuthor,
          onSelectItem: (item) => setSourceActionItem(item),
          renderImage: (item, compact) => {
            const temp = isTemporaryArtifactPath(item.path);
            const scope: ArtifactScope = temp ? 'temporary' : openKey === LINKED_KEY ? 'linked' : 'artifacts';
            const cleanItem = temp
              ? { ...item, path: item.path.slice(TEMPORARY_ARTIFACT_PREFIX.length) }
              : scope === 'linked'
                ? { ...item, path: linked.wirePath(item.path) ?? item.path }
                : item;
            return (
              <ArtifactThumbnail
                key={`${sessionId}:${scope}:${cleanItem.path}:${item.modifiedAt}:${item.size}`}
                sessionId={sessionId}
                item={cleanItem}
                scope={scope}
                compact={compact}
                active
              />
            );
          },
        }}
        renderCatchAll={renderCatchAll}
      />
      <Sheet open={sourceActionItem !== undefined} onOpenChange={(open) => !open && setSourceActionItem(undefined)}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{sourceActionItem?.name ?? ''}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            {sourceActionItem && sessionId !== null
              ? (() => {
                  const temp = isTemporaryArtifactPath(sourceActionItem.path);
                  const itemScope: ArtifactScope = temp ? 'temporary' : openKey === LINKED_KEY ? 'linked' : 'artifacts';
                  const requestPath = temp
                    ? sourceActionItem.path.slice(TEMPORARY_ARTIFACT_PREFIX.length)
                    : itemScope === 'linked'
                      ? (linked.wirePath(sourceActionItem.path) ?? sourceActionItem.path)
                      : sourceActionItem.path;
                  return (
                    <SelectionFileActions
                      key={`${sessionId}:${itemScope}:${requestPath}`}
                      sessionId={sessionId}
                      path={requestPath}
                      label={sourceActionItem.name}
                      scope={itemScope}
                      canShare={itemScope === 'artifacts' && actions.share}
                      targets={itemScope === 'artifacts' ? targets : []}
                      nativeSaveFile={props.nativeSaveFile}
                      onMoved={() => setSourceActionItem(undefined)}
                    />
                  );
                })()
              : null}
          </SheetBody>
        </SheetContent>
      </Sheet>
    </View>
  );
}

function ArtifactThumbnail({
  sessionId,
  item,
  scope,
  compact,
  active,
}: {
  sessionId: string | null;
  item: ArtifactItem;
  scope: ArtifactScope;
  compact: boolean;
  active: boolean;
}) {
  const [uri, setUri] = useState<string>();
  useEffect(() => {
    if (uri !== undefined || !active || sessionId === null || item.size > 5 * 1024 * 1024) return;
    const controller = new AbortController();
    void fetchArtifactMedia(sessionId, item.path, controller.signal, scope)
      .then((media) => {
        if (!controller.signal.aborted && media.mimeType.startsWith('image/'))
          setUri(`data:${media.mimeType};base64,${media.data}`);
      })
      // A failed thumbnail keeps the image placeholder; opening still uses the full preview route.
      .catch(() => {
        if (!controller.signal.aborted) setUri(undefined);
      });
    return () => controller.abort();
  }, [sessionId, item.path, item.size, item.modifiedAt, scope, active, uri]);
  return active && uri ? (
    <Image
      accessibilityLabel={item.name}
      source={{ uri }} // A row crops to fill its small square; a grid tile shows the whole picture.
      resizeMode={compact ? 'cover' : 'contain'}
      style={styles.image}
    />
  ) : (
    <ImageIcon size={compact ? 18 : 28} />
  );
}

function SelectionFileActions({
  sessionId,
  path,
  label,
  scope,
  canShare,
  targets,
  nativeSaveFile,
  onMoved,
}: {
  sessionId: string;
  path: string;
  label: string;
  scope: ArtifactScope;
  canShare: boolean;
  targets: readonly { id: string; label: string }[];
  nativeSaveFile?: WebPluginSlotProps['nativeSaveFile'];
  onMoved?: () => void;
}) {
  const t = useT();
  const [move, setMove] = useState<{ pending?: string; confirm?: boolean; error?: string }>({});
  const pendingMove = useSyncExternalStore(
    (listener) => {
      const subscription = artifactPendingMoves.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    () => artifactPendingMoves.select(artifactPendingMoves.store.state, sessionId)[artifactActionKey(scope, path)],
  );
  const moving = useRef(false);
  const moveTo = async (space: string) => {
    if (scope !== 'artifacts' || moving.current || pendingMove !== undefined) return;
    moving.current = true;
    setArtifactMovePending(sessionId, scope, path, space);
    setMove({ pending: space, confirm: true });
    artifactMoveNotice.update(sessionId, () => null);
    const target = targets.find((entry) => entry.id === space);
    const spaceName = space === 'personal' ? t('space.ui.personal', 'Personal') : (target?.label ?? space);
    try {
      const result = await moveArtifactToSpace(sessionId, path, space);
      artifactMoveNotice.update(sessionId, () => ({
        path,
        space: spaceName,
        reference: result.reference,
        partial: Boolean(result.partial),
      }));
      setMove({});
      void refreshArtifacts(sessionId, new AbortController().signal);
      if (!result.partial) onMoved?.();
    } catch (error) {
      setMove({ confirm: true, error: moveFailureCopy(error, label, spaceName, t) });
    } finally {
      setArtifactMovePending(sessionId, scope, path, undefined);
      moving.current = false;
    }
  };
  const { canSave, saving, note, failed, save, cancel } = useBoundedFileSave({
    key: `${sessionId}:${scope}:${path}`,
    prepareSave: nativeSaveFile ? (signal) => prepareArtifactSave(sessionId, path, signal, scope) : undefined,
    nativeSaveFile,
  });
  const allowMove = scope === 'artifacts' && targets.length > 0;
  const allowShare = scope === 'artifacts' && canShare;
  if (!canSave && !allowShare && !allowMove && scope !== 'temporary') return null;
  return (
    <View style={styles.selectionActions}>
      {scope === 'temporary' ? (
        <InfoStrip
          message={t('artifact.ui.temporaryReadOnly', 'Temporary scratch file (read-only). Save a copy to keep it.')}
        />
      ) : null}
      {allowMove ? (
        <ArtifactMoveAction
          label={label}
          spaces={targets}
          pendingSpace={move.pending ?? pendingMove?.space}
          confirm={move.confirm}
          error={move.error}
          onAsk={() => setMove({ confirm: true })}
          onCancel={() => setMove({})}
          onMove={(space) => void moveTo(space)}
        />
      ) : null}
      {allowShare ? <ArtifactShareAction sessionId={sessionId} path={path} label={label} /> : null}
      {canSave ? (
        <Button variant="outline" onPress={() => (saving ? cancel() : void save())} style={styles.minTouch}>
          {saving
            ? t('nativeComponents.fileViewer.cancelDownload', 'Cancel download')
            : failed
              ? t('nativeComponents.fileViewer.retry', 'Try again')
              : t('nativeComponents.fileViewer.download', 'Download')}
        </Button>
      ) : null}
      {note ? <Text style={styles.note}>{note}</Text> : null}
      {failed ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {failed}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  container: { flex: 1 },
  minTouch: { minHeight: TOUCH_TARGET_MIN, minWidth: TOUCH_TARGET_MIN },
  image: { width: '100%', height: '100%' },
  selectionActions: { alignSelf: 'stretch', gap: theme.spacing(2) },
  note: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  error: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.red },
}));
