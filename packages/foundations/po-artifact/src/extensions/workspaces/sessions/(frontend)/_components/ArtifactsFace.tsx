import { watchPanelReads } from '@agimon-ai/po-core/web';
import { PO_REFERENCE_DRAG_TYPE, useT } from '@agimon-ai/po-core/web';
import type { PoDragReference, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Button,
  ExternalLinkIcon,
  FileBrowser,
  fileKind,
  type FileItem,
  FolderIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useMemo, useState } from 'react';

import { TEMPORARY_ARTIFACT_PREFIX } from '../../../../../constants/artifacts';
import { artifactsChannelType } from '../../../../../types/artifacts';
import { artifactSourceSlot } from '../../../../../types/artifactSource';
import { artifactListCopy } from '../_lib/artifactPreviewState';
import { refreshArtifacts } from '../_lib/artifactsApi';
import {
  claimTemporaryArtifacts,
  groupArtifactSources,
  initialArtifactSource,
  matchesArtifactQuery,
} from '../_lib/artifactSources';
import {
  artifactBrowse,
  artifactLayout,
  artifacts,
  artifactSeen,
  DEFAULT_ARTIFACT_BROWSE,
  markAllArtifactsViewed,
  markArtifactViewed,
  setArtifactLayout,
  updateArtifactBrowse,
} from '../_lib/artifactsStore';
import {
  artifactStatus,
  linkedFiles,
  moveTargets,
  scopedItems,
  parseArtifactReference,
  type ArtifactLocation,
} from '../_lib/artifactView';
import { authorSourceAction } from '../_lib/authorSourceAction';
import { ArtifactMoveAction } from './ArtifactMoveAction';
import { ArtifactMoveNoticeBar, useArtifactMove } from './ArtifactPreviewPanel';
import { ArtifactShareDialog, useArtifactActions, useArtifactReveal } from './ArtifactShareDialog';
import type { ArtifactSourceHost } from './ArtifactSourceParts';
import { type ArtifactSourceSection, ArtifactSourcesView } from './ArtifactSourcesView';
import { ArtifactThumbnail, openArtifact, useTemporaryFiles } from './ArtifactsPanel';

const THUMBNAIL_BYTES = 5 * 1024 * 1024;
const OTHER_KEY = 'other';
const LINKED_KEY = 'linked';

const parentsOf = (path: string) =>
  path
    .split('/')
    .slice(0, -1)
    .map((_, index, segments) => segments.slice(0, index + 1).join('/'));

/**
 * The right-rail Artifacts face: one section per plugin that fills `artifacts.source`, then Files (the default)
 * and Linked (files of the sessions this one started, only when there are any). Temporary files are agent scratch:
 * a section lists the ones it claims with `temporary` (as `temporary:<path>`, never New, never moved); the rest are
 * only opened from a transcript link.
 */
export function ArtifactsFace(props: WebPluginSlotProps) {
  const t = useT();
  const { sessionId, workspaceId, authGeneration, holdSessionChannelTypes, surfaceVisible } = props;
  const denied = props.ownerLiveStatus?.authorization === 'denied';
  const movement = useArtifactMove(props);
  const actions = useArtifactActions(sessionId);
  const reveal = useArtifactReveal(sessionId);
  const [sharePath, setSharePath] = useState<string | null>(null);
  const snapshot = useStore(artifacts.store, (state) => artifacts.select(state, sessionId));
  const seen = useStore(artifactSeen.store, (state) => (sessionId === null ? undefined : state[sessionId]));
  const browse = useStore(artifactBrowse.store, (state) =>
    sessionId === null ? DEFAULT_ARTIFACT_BROWSE : (state[sessionId] ?? DEFAULT_ARTIFACT_BROWSE),
  );
  const stored = useStore(artifactLayout.store);
  const { snapshot: linkedSnapshot, retry: retryLinked } = useTemporaryFiles(
    sessionId,
    !denied && surfaceVisible !== false,
    'linked',
  );
  const linked = useMemo(() => linkedFiles(linkedSnapshot), [linkedSnapshot]);
  const fills = props.slotData(artifactSourceSlot);
  // ponytail: temporary files refetch on open and on every artifact push, not when a temporary file is written, so a
  // new temporary board shows on the next push or reopen. Session temp trimming can also remove old ones.
  const { snapshot: temporarySnapshot } = useTemporaryFiles(
    sessionId,
    !denied && surfaceVisible !== false && fills.some((fill) => fill.data.temporary === true),
    'temporary',
  );
  // One search per session, shared with the catch-all FileBrowser's own search field.
  const query = browse.query;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const subscription = artifacts.store.subscribe(() => setNow(Date.now()));
    return () => subscription.unsubscribe();
  }, []);
  const author = authorSourceAction(props);
  useEffect(() => {
    if (sessionId === null) return;
    // Keep the file Author shows highlighted; the open section never changes on its own.
    return author?.watchFocusedPath?.(sessionId, (path) => {
      if (typeof path !== 'string') return;
      const reference = parseArtifactReference(path);
      if (!reference) return;
      const current = artifactBrowse.store.state[sessionId] ?? DEFAULT_ARTIFACT_BROWSE;
      const missing = parentsOf(reference.path).filter((parent) => !current.expanded.includes(parent));
      if (current.openPath === reference.path && missing.length === 0) return;
      updateArtifactBrowse(sessionId, (browse) => ({
        ...browse,
        openPath: reference.path,
        expanded: [...browse.expanded, ...missing],
      }));
    });
  }, [author, sessionId]);
  // Every open reads the folder, so files that arrived outside a tool call show up; the server never polls for them.
  useEffect(() => {
    if (sessionId === null) return;
    if (denied) return artifacts.drop(sessionId);
    if (surfaceVisible === false) return;
    return watchPanelReads(
      sessionId,
      () => holdSessionChannelTypes?.(sessionId, [artifactsChannelType]),
      (signal, live) => void refreshArtifacts(sessionId, signal, live),
    );
  }, [sessionId, workspaceId, authGeneration, denied, holdSessionChannelTypes, surfaceVisible]);
  const update = (change: Partial<typeof browse>) => {
    if (sessionId !== null) updateArtifactBrowse(sessionId, (current) => ({ ...current, ...change }));
  };

  const sections = useMemo((): ArtifactSourceSection[] => {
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
    const grouped = groupArtifactSources(scopedItems(snapshot, 'artifacts'), sources);
    const temporary = claimTemporaryArtifacts(temporarySnapshot?.items ?? [], sources);
    const matching = (items: readonly FileItem[]) => items.filter((item) => matchesArtifactQuery(item, query));
    return [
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
              icon: ExternalLinkIcon,
              items: matching(linked.items),
              tracked: false as const,
            },
          ]
        : []),
    ];
  }, [fills, snapshot, temporarySnapshot, linked, query, t]);

  // Recent until the person picks a source, so new files elsewhere never move them.
  const openKey = initialArtifactSource(
    browse.source,
    sections.map((section) => section.key),
  );
  // Without po-space there is nowhere to move to, though desktop reveal or share may still be available.
  const targets = moveTargets(snapshot);
  const hasActions = targets.length > 0 || actions.reveal || actions.share;
  const open = (item: FileItem, location: ArtifactLocation) => {
    if (sessionId === null) return;
    // A linked file is listed under its session's name and read by that session's id.
    openArtifact(props, location === 'linked' ? (linked.wirePath(item.path) ?? item.path) : item.path, location);
    if (location === 'artifacts') markArtifactViewed(sessionId, item);
    // Expand the folders holding the opened file, so the person keeps their place once filters clear.
    update({
      openPath: item.path,
      expanded: [...browse.expanded, ...parentsOf(item.path).filter((path) => !browse.expanded.includes(path))],
    });
  };
  const renderActions = (item: FileItem) =>
    hasActions && sessionId !== null ? (
      <ArtifactMoveAction
        menu
        label={item.name}
        spaces={targets}
        pendingSpace={movement.moving?.path === item.path ? movement.moving.space : undefined}
        disabled={movement.moving !== undefined}
        error={movement.failure?.path === item.path ? movement.failure.text : undefined}
        onMove={(space) => void movement.move(item.path, space)}
        onReveal={actions.reveal ? () => void reveal.reveal(item.path) : undefined}
        revealing={reveal.revealingPath === item.path}
        onShare={actions.share ? () => setSharePath(item.path) : undefined}
      />
    ) : null;
  const thumbnail = (item: FileItem, location: ArtifactLocation) =>
    sessionId !== null && fileKind(item.path) === 'Image' && item.size <= THUMBNAIL_BYTES ? (
      <ArtifactThumbnail key={`${location}:${item.path}`} sessionId={sessionId} item={item} scope={location} />
    ) : undefined;
  // A claimed temporary file keeps its prefix in the list and is read without it from the temporary folder.
  const isTemporary = (item: FileItem) => item.path.startsWith(TEMPORARY_ARTIFACT_PREFIX);
  const temporaryFile = (item: FileItem) => ({ ...item, path: item.path.slice(TEMPORARY_ARTIFACT_PREFIX.length) });
  const openTemporary = (item: FileItem) => {
    if (sessionId === null) return;
    openArtifact(props, temporaryFile(item).path, 'temporary');
    update({ openPath: item.path });
  };
  // Session artifacts drag as a Po reference other panels can drop; temporary and linked files have no lasting reference.
  const dragData = (item: FileItem) => {
    if (sessionId === null || isTemporary(item)) return undefined;
    const reference = `artifact:${item.path}`;
    const payload: PoDragReference = { sessionId, reference };
    return { [PO_REFERENCE_DRAG_TYPE]: JSON.stringify(payload), 'text/plain': `@${reference}` };
  };
  const host: ArtifactSourceHost = {
    now,
    openPath: browse.openPath,
    isFresh: (item) => !isTemporary(item) && artifactStatus(item, seen) !== 'viewed',
    open: (item) => (isTemporary(item) ? openTemporary(item) : open(item, 'artifacts')),
    renderThumbnail: (item) =>
      isTemporary(item) ? thumbnail(temporaryFile(item), 'temporary') : thumbnail(item, 'artifacts'),
    renderActions: (item) => (isTemporary(item) ? null : renderActions(item)),
    ...(author && sessionId !== null
      ? { openInAuthor: (path: string) => props.openTransientTab(author.createTab({ sessionId, path })) }
      : {}),
    dragData,
  };

  if (denied) return null;
  return (
    <>
      <ArtifactSourcesView
        key={sessionId}
        sessionId={sessionId ?? ''}
        sections={sections}
        openKey={openKey}
        onOpenKeyChange={(source) => update({ source })}
        query={query}
        onQueryChange={(next) => update({ query: next })}
        onMarkAllViewed={
          sessionId !== null && snapshot.items.some((item) => artifactStatus(item, seen) !== 'viewed')
            ? () => markAllArtifactsViewed(sessionId, snapshot.items)
            : undefined
        }
        loading={sessionId !== null && !snapshot.loaded}
        // A failed open refresh keeps the files already listed; the error replaces the list only when there is none.
        error={
          sessionId === null
            ? t('artifact.ui.unavailable', 'The session is unavailable.')
            : snapshot.items.length > 0 || snapshot.errorState === undefined
              ? undefined
              : artifactListCopy(snapshot.errorState, t)
        }
        onRetry={sessionId === null ? undefined : () => void refreshArtifacts(sessionId, new AbortController().signal)}
        notice={
          sessionId !== null || linkedSnapshot?.errorState ? (
            <>
              {sessionId !== null ? (
                <ArtifactMoveNoticeBar sessionId={sessionId} openPage={props.openPage} className="shrink-0 px-5 pt-2" />
              ) : null}
              {reveal.failure ? (
                <p role="alert" className="shrink-0 px-5 pt-2 text-sm text-po-red">
                  {reveal.failure.text}
                </p>
              ) : null}
              {linkedSnapshot?.errorState ? (
                <output className="flex shrink-0 items-center gap-2 px-5 pt-2 text-sm text-po-dim">
                  <span className="min-w-0 flex-1">
                    {t('artifact.ui.linkedFailed', "Files from linked sessions didn't load")}
                  </span>
                  <Button variant="ghost" size="sm" onClick={retryLinked}>
                    {t('artifact.state.retry', 'Try again')}
                  </Button>
                </output>
              ) : null}
              {snapshot.truncated || linkedSnapshot?.truncated ? (
                <output className="flex shrink-0 items-center gap-2 px-5 pt-2 text-sm text-po-dim">
                  {t(
                    'artifact.ui.incomplete',
                    'Too many files to show them all. Search only covers the files listed here.',
                  )}
                </output>
              ) : null}
            </>
          ) : undefined
        }
        host={host}
        renderCatchAll={(section) => {
          const location: ArtifactLocation = section.key === LINKED_KEY ? 'linked' : 'artifacts';
          const tracked = location === 'artifacts';
          return (
            <FileBrowser
              label={section.label}
              emptyDescription={
                query.trim()
                  ? t('artifact.ui.noMatches', 'No files match your search.')
                  : tracked
                    ? t('artifact.ui.unclaimedHelp', 'Other files from this session appear here.')
                    : t('artifact.ui.linkedHelp', 'Files from sessions this one started show up here.')
              }
              items={section.items}
              loading={!tracked && linkedSnapshot === undefined}
              now={now}
              // Linked files are not tracked, so they carry no markers.
              statusOf={tracked ? (item) => artifactStatus(item, seen) : undefined}
              layout={stored === 'grid' ? 'grid' : 'tree'}
              onLayoutChange={setArtifactLayout}
              query={browse.query}
              onQueryChange={(query) => update({ query })}
              filters={{ ...browse.filters, status: tracked ? browse.filters.status : 'all' }}
              onFiltersChange={(filters) => {
                update({ filters: { ...filters, location: 'artifacts' } });
                setNow(Date.now());
              }}
              sort={browse.sort}
              direction={browse.direction}
              onSortChange={(sort, direction) => update({ sort, direction })}
              expanded={new Set(browse.expanded)}
              onToggleFolder={(path) =>
                update({
                  expanded: browse.expanded.includes(path)
                    ? browse.expanded.filter((entry) => entry !== path)
                    : [...browse.expanded, path],
                })
              }
              openPath={tracked ? browse.openPath : undefined}
              onOpen={(item) => open(item, location)}
              renderRowActions={tracked && hasActions ? renderActions : undefined}
              itemDrag={tracked ? dragData : undefined}
              renderThumbnail={(item) =>
                thumbnail(
                  location === 'linked' ? { ...item, path: linked.wirePath(item.path) ?? item.path } : item,
                  location,
                )
              }
            />
          );
        }}
      />
      <ArtifactShareDialog sessionId={sessionId} path={sharePath} onClose={() => setSharePath(null)} />
    </>
  );
}
