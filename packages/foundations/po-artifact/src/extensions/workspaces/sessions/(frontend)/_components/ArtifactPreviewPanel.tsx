import { useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Button,
  EmptyState,
  FileIcon,
  FilePreview,
  FolderIcon,
  LoadingState,
  LockIcon,
  MediaPreview,
  MonitorIcon,
  markdownMediaReview,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ArtifactPreview, ArtifactScope } from '../../../../../types/artifacts';
import {
  artifactPreviewState,
  artifactRequestPath,
  artifactStateCopy,
  folderItems,
  moveFailureCopy,
  moveNoticeCopy,
  type ArtifactPreviewState,
} from '../_lib/artifactPreviewState';
import {
  artifactBlob,
  fetchArtifactPreview,
  loadArtifactImage,
  moveArtifactToSpace,
  refreshArtifacts,
} from '../_lib/artifactsApi';
import { artifactMoveNotice, artifacts, markArtifactViewed } from '../_lib/artifactsStore';
import { artifactReference, artifactTabId, moveTargets, scopedItems } from '../_lib/artifactView';
import { authorSourceAction } from '../_lib/authorSourceAction';
import { authorArtifactTab } from '../_lib/openArtifact';
import { ArtifactMoveAction } from './ArtifactMoveAction';
import { ArtifactShareDialog, useArtifactActions, useArtifactReveal } from './ArtifactShareDialog';

export function ArtifactMedia({
  sessionId,
  path,
  revision,
  scope,
}: {
  sessionId: string;
  path: string;
  revision: string;
  scope: ArtifactScope;
}) {
  const t = useT();
  const [loaded, setLoaded] = useState<{
    source: string;
    url?: string;
    mimeType?: string;
    error?: ArtifactPreviewState;
  }>();
  // Bumped by Try again; a new source reads the media once more.
  const [attempt, setAttempt] = useState(0);
  const file = `${scope}:${sessionId}:${path}:${revision}`;
  const source = `${file}:${attempt}`;
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    void artifactBlob(sessionId, path, controller.signal, scope)
      .then((blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setLoaded({ source, url, mimeType: blob.type });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoaded({ source, error: artifactPreviewState(error) });
      });
    return () => {
      controller.abort();
      if (url !== undefined) URL.revokeObjectURL(url);
    };
  }, [sessionId, path, source, scope]);
  const current = loaded?.source === source ? loaded : undefined;
  // While a retry runs, the failure stays on screen with its button busy, as the approved Retrying target shows.
  const failure = current?.error ?? (loaded?.source.startsWith(`${file}:`) ? loaded.error : undefined);
  return current?.url ? (
    <MediaPreview src={current.url} path={path} contentType={current.mimeType} />
  ) : failure !== undefined ? (
    <EmptyState
      tone="error"
      icon={<FileIcon />}
      title={t('artifact.ui.mediaFailed', "Couldn't load this file")}
      // The raw failure can carry local paths, so only the classified copy shows.
      description={artifactStateCopy(failure, path, undefined, t).description}
      action={{
        label: t('artifact.state.retry', 'Try again'),
        onAction: () => setAttempt((value) => value + 1),
        loading: current === undefined,
      }}
    />
  ) : (
    <LoadingState size="panel" rows={1} label={t('artifact.ui.mediaLoading', 'Loading artifact media...')} />
  );
}

/** Review provenance names artifacts the way Author opens them; a temporary or linked file keeps its plain path. */
function provenance(scope: ArtifactScope, relative: string): string {
  return scope === 'artifacts' ? artifactReference(relative) : relative;
}

/** Both the list and preview use the same move, recovery and notice lifecycle. */
export function useArtifactMove(props: WebPluginSlotProps) {
  const t = useT();
  const { sessionId } = props;
  const [moving, setMoving] = useState<{ path: string; space: string }>();
  const [failure, setFailure] = useState<{ path: string; text: string }>();
  // State lags a double press within one frame; the ref refuses the second request at once.
  const busy = useRef(false);
  const move = async (path: string, space: string) => {
    if (sessionId === null || busy.current) return;
    busy.current = true;
    setMoving({ path, space });
    setFailure(undefined);
    artifactMoveNotice.update(sessionId, () => null);
    const target = moveTargets(artifacts.select(artifacts.store.state, sessionId)).find((entry) => entry.id === space);
    const spaceName = space === 'personal' ? t('space.ui.personal', 'Personal') : (target?.label ?? space);
    try {
      const result = await moveArtifactToSpace(sessionId, path, space);
      // The notice shows at once; the list catches up without holding it back.
      artifactMoveNotice.update(sessionId, () => ({
        path,
        space: spaceName,
        reference: result.reference,
        partial: Boolean(result.partial),
      }));
      void refreshArtifacts(sessionId, new AbortController().signal);
      // A partial move kept the session copy, so the open preview stays useful.
      if (result.partial) return;
      props.closeTransientTab(artifactTabId(sessionId, path));
      const authorTab = authorSourceAction(props)?.createTab({ sessionId, path: `artifact:${path}` });
      if (authorTab) props.closeTransientTab(authorTab.id);
    } catch (error) {
      setFailure({ path, text: moveFailureCopy(error, path.split('/').at(-1) ?? path, spaceName, t) });
    } finally {
      busy.current = false;
      setMoving(undefined);
    }
  };
  return { move, moving, failure };
}

/** The last move's outcome with a way to the file in its space; `path` limits it to that file's preview. */
export function ArtifactMoveNoticeBar({
  sessionId,
  path,
  openPage,
  className,
}: {
  sessionId: string;
  path?: string;
  openPage?: WebPluginSlotProps['openPage'];
  className?: string;
}) {
  const t = useT();
  const notice = useStore(artifactMoveNotice.store, (state) => artifactMoveNotice.select(state, sessionId));
  if (!notice || (path !== undefined && notice.path !== path)) return null;
  return (
    <output className={`flex items-center gap-2 text-sm text-po-dim ${className ?? ''}`}>
      <span className="min-w-0 flex-1">{moveNoticeCopy(notice, t)}</span>
      {openPage ? (
        <Button variant="ghost" size="sm" onClick={() => openPage('space', notice.reference)}>
          {t('artifact.ui.openInSpace', 'Open in Space')}
        </Button>
      ) : null}
      <Button variant="ghost" size="sm" onClick={() => artifactMoveNotice.update(sessionId, () => null)}>
        {t('artifact.ui.dismiss', 'Dismiss')}
      </Button>
    </output>
  );
}

export function ArtifactPreviewPanel(
  props: Omit<WebPluginSlotProps, 'sessionId'> & {
    sessionId: string;
    path: string;
    scope?: ArtifactScope;
    notice?: string;
  },
) {
  const t = useT();
  const movement = useArtifactMove(props);
  const { path, sessionId, scope = 'artifacts' } = props;
  const snapshot = useStore(artifacts.store, (state) => artifacts.select(state, sessionId));
  const targets = moveTargets(snapshot);
  const listedItems = scopedItems(snapshot, scope);
  const item = listedItems.find((candidate) => candidate.path === path);
  // A link to a folder names it, often with a trailing slash; its listed files prove it without a read.
  const inFolder = folderItems(listedItems, path);
  // Only the session's own files are listed in its snapshot; the other scopes are read as asked.
  // Not listed is not deleted: the list holds files only and can lag, so an unlisted path is still read.
  const revision =
    scope !== 'artifacts'
      ? scope
      : item
        ? `${item.modifiedAt}:${item.size}`
        : inFolder.length > 0
          ? 'folder'
          : snapshot.loaded
            ? 'unlisted'
            : 'initial';
  const [attempt, setAttempt] = useState(0);
  // A folder tab, such as an approval's folder, lists its files at once.
  const [showFiles, setShowFiles] = useState(true);
  const [loaded, setLoaded] = useState<{
    sessionId: string;
    path: string;
    revision: string;
    scope: ArtifactScope;
    attempt: number;
    preview?: ArtifactPreview;
    error?: unknown;
  }>();
  useEffect(() => {
    if (revision === 'folder') return;
    const controller = new AbortController();
    void fetchArtifactPreview(sessionId, artifactRequestPath(path), controller.signal, scope)
      .then((preview) => {
        if (!controller.signal.aborted) setLoaded({ sessionId, path, revision, scope, attempt, preview });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setLoaded({ sessionId, path, revision, scope, attempt, error });
      });
    return () => controller.abort();
  }, [sessionId, path, revision, scope, attempt]);
  const same =
    loaded !== undefined &&
    loaded.sessionId === sessionId &&
    loaded.path === path &&
    loaded.revision === revision &&
    loaded.scope === scope;
  const current = same && loaded.attempt === attempt ? loaded : undefined;
  // While a retry runs, the failure stays on screen with its button busy, as the approved target shows.
  const failure = current?.error ?? (same && loaded.attempt !== attempt ? loaded.error : undefined);
  const retrying = current === undefined && failure !== undefined;
  const state: ArtifactPreviewState | undefined =
    revision === 'folder' ? 'folder' : failure !== undefined ? artifactPreviewState(failure) : undefined;
  const retry = {
    label: t('artifact.state.retry', 'Try again'),
    onAction: () => setAttempt((value) => value + 1),
    loading: retrying,
  };
  const copy = state
    ? artifactStateCopy(state, path, scope === 'artifacts' ? inFolder.length : undefined, t)
    : undefined;
  const status =
    state && copy ? (
      <EmptyState
        tone={state === 'failed' ? 'error' : 'neutral'}
        icon={
          state === 'folder' ? (
            <FolderIcon />
          ) : state === 'denied' ? (
            <LockIcon />
          ) : state === 'offline' ? (
            <MonitorIcon />
          ) : (
            <FileIcon />
          )
        }
        title={copy.title}
        description={copy.description}
        action={
          state === 'folder' && inFolder.length > 0 && !showFiles
            ? { label: t('artifact.state.showFiles', 'Show files'), onAction: () => setShowFiles(true) }
            : state === 'failed'
              ? retry
              : undefined
        }
        secondaryAction={state === 'offline' ? retry : undefined}
      >
        {state === 'folder' && showFiles ? (
          <ul className="flex w-full flex-col gap-1">
            {inFolder.map((entry) => (
              <li key={entry.path} className="w-full">
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start gap-2"
                  onClick={() => {
                    markArtifactViewed(sessionId, entry);
                    props.openTransientTab(
                      authorArtifactTab(props, artifactReference(entry.path)) ?? artifactTab(sessionId, entry.path),
                    );
                  }}
                >
                  <FileIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
                  <span className="truncate">{entry.path.slice(artifactRequestPath(path).length + 1)}</span>
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </EmptyState>
    ) : undefined;
  const loadImage = useCallback(
    (imagePath: string) => {
      return loadArtifactImage(sessionId, path, imagePath, scope).then((image) => ({
        ...image,
        path: provenance(scope, image.path),
      }));
    },
    [sessionId, path, scope],
  );
  const actions = useArtifactActions(sessionId);
  const reveal = useArtifactReveal(sessionId);
  const [sharePath, setSharePath] = useState<string | null>(null);
  const previewReady = current?.preview !== undefined;
  const canReveal = previewReady && actions.reveal;
  const canShare = previewReady && actions.share;
  const hasActions = targets.length > 0 || canReveal || canShare;
  return (
    <>
      <FilePreview
        source={
          scope === 'temporary'
            ? t('artifact.ui.temporaryFile', 'Temporary file')
            : scope === 'linked'
              ? t('artifact.ui.linkedArtifact', 'Linked artifact')
              : t('artifact.ui.artifact', 'Artifact')
        }
        actions={
          <>
            {props.notice ? <output className="text-sm text-po-dim">{props.notice}</output> : null}
            <ArtifactMoveNoticeBar sessionId={sessionId} path={path} openPage={props.openPage} />
            {scope === 'artifacts' && state === undefined && hasActions ? (
              <ArtifactMoveAction
                label={path.split('/').at(-1) ?? path}
                spaces={targets}
                pendingSpace={movement.moving?.path === path ? movement.moving.space : undefined}
                error={movement.failure?.path === path ? movement.failure.text : undefined}
                onMove={(space) => void movement.move(path, space)}
                onReveal={canReveal ? () => void reveal.reveal(path) : undefined}
                revealing={reveal.revealingPath === path}
                revealError={reveal.failure?.path === path ? reveal.failure.text : undefined}
                onShare={canShare ? () => setSharePath(path) : undefined}
              />
            ) : null}
          </>
        }
        // A linked path leads with its session's id, which means nothing to the person.
        path={scope === 'linked' ? path.slice(path.indexOf('/') + 1) : path}
        preview={current?.preview}
        status={status}
        loadImage={loadImage}
        documentPath={provenance(scope, path)}
        renderMediaReview={markdownMediaReview(props)}
        media={<ArtifactMedia sessionId={sessionId} path={path} revision={revision} scope={scope} />}
      />
      <ArtifactShareDialog sessionId={sessionId} path={sharePath} onClose={() => setSharePath(null)} />
    </>
  );
}

export function artifactTab(
  sessionId: string,
  path: string,
  scope: ArtifactScope = 'artifacts',
  notice?: string,
): TransientTab {
  return {
    id: `${scope === 'artifacts' ? '' : `${scope}:`}${artifactTabId(sessionId, path)}`,
    label: path.split('/').at(-1) ?? path,
    panel: (props) => (
      <ArtifactPreviewPanel {...props} sessionId={sessionId} path={path} scope={scope} notice={notice} />
    ),
    // A transcript link to an artifact counts as viewing it; temporary files are not tracked.
    ...(scope === 'artifacts'
      ? {
          onOpen: (owner: string) => {
            const item = artifacts.select(artifacts.store.state, owner).items.find((entry) => entry.path === path);
            if (item !== undefined) markArtifactViewed(owner, item);
          },
        }
      : {}),
  };
}
