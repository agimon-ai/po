import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  EmptyState,
  FileIcon,
  FileViewer,
  FolderIcon,
  InfoStrip,
  ListRow,
  LockIcon,
  MonitorIcon,
  fontOf,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useRef, useState, useSyncExternalStore } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ArtifactItem, ArtifactScope } from '../../../../../types/artifacts';
import { artifactActionKey } from '../_lib/apiContracts';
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
  fetchArtifactMedia,
  fetchArtifactPreview,
  loadArtifactImage,
  moveArtifactToSpace,
  prepareArtifactSave,
  refreshArtifacts,
} from '../_lib/artifactsApi.native';
import { artifactMoveNotice, artifactPendingMoves, setArtifactMovePending } from '../_lib/artifactsStore.native';
import { artifactReference, artifactTabId, moveTargets, scopedItems } from '../_lib/artifactView';
import { authorArtifactTab, isArtifactFolder } from '../_lib/openArtifact';
import { useArtifacts } from './artifactHooks.native';
import { ArtifactShareAction, useNativeArtifactActions } from './ArtifactShareAction.native';

const TOUCH_TARGET_MIN = 44;

export function ArtifactPanel({
  path,
  scope = 'artifacts',
  ...props
}: WebPluginSlotProps & {
  path: string;
  scope?: ArtifactScope;
  item?: ArtifactItem;
  onOpenPath?: (path: string) => void;
}) {
  const t = useT();
  const snapshot = useArtifacts(props.sessionId);
  const listed = scopedItems(snapshot, scope);
  const item = props.item ?? listed.find((item) => item.path === path);
  // A link to a folder names it, often with a trailing slash; its listed files prove it without a read.
  const inFolder = folderItems(listed, path);
  const listedFolder = scope === 'artifacts' && item === undefined && inFolder.length > 0;
  const [failure, setFailure] = useState<{ state: ArtifactPreviewState; retrying?: boolean }>();
  // A folder tab, such as an approval's folder, lists its files at once.
  const [showFiles, setShowFiles] = useState(true);
  const sessionId = props.sessionId;
  const actions = useNativeArtifactActions(sessionId);
  const targets = moveTargets(snapshot);
  const [move, setMove] = useState<{ pending?: string; confirm?: boolean; error?: string }>({});
  const pendingMove = useSyncExternalStore(
    (listener) => {
      const subscription = artifactPendingMoves.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    () =>
      sessionId === null
        ? undefined
        : artifactPendingMoves.select(artifactPendingMoves.store.state, sessionId)[artifactActionKey(scope, path)],
  );
  const notice = useSyncExternalStore(
    (listener) => {
      const subscription = artifactMoveNotice.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    () => (sessionId === null ? null : artifactMoveNotice.select(artifactMoveNotice.store.state, sessionId)),
  );
  const name = path.split('/').at(-1) ?? path;
  // State lags a double press within one frame; the ref refuses the second request at once.
  const moving = useRef(false);
  const moveTo = async (space: string) => {
    if (sessionId === null || scope !== 'artifacts' || moving.current || pendingMove !== undefined) return;
    moving.current = true;
    setArtifactMovePending(sessionId, scope, path, space);
    setMove({ pending: space, confirm: true });
    artifactMoveNotice.update(sessionId, () => null);
    const target = targets.find((entry) => entry.id === space);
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
      setMove({});
      void refreshArtifacts(sessionId, new AbortController().signal);
      // A partial move kept the session copy, so the open preview stays useful.
      if (!result.partial) props.closeTransientTab(artifactTab(sessionId, path).id);
    } catch (error) {
      setMove({ confirm: true, error: moveFailureCopy(error, name, spaceName, t) });
    } finally {
      setArtifactMovePending(sessionId, scope, path, undefined);
      moving.current = false;
    }
  };
  const query = scope === 'artifacts' ? undefined : scope;
  const requestPath = artifactRequestPath(path);
  const openPath = (next: string) => {
    if (props.onOpenPath) props.onOpenPath(next);
    else if (sessionId !== null) {
      const author =
        scope === 'artifacts' && !isArtifactFolder(listed, next)
          ? authorArtifactTab(props, artifactReference(next))
          : undefined;
      props.openTransientTab(author ?? artifactTab(sessionId, next, scope));
    }
  };
  // Keeps the failure on screen with its button busy while the read runs again, then hands back to the viewer.
  const retry = () => {
    if (sessionId === null || failure?.retrying) return;
    setFailure((current) => (current ? { ...current, retrying: true } : current));
    fetchArtifactPreview(sessionId, requestPath, new AbortController().signal, scope).then(
      () => setFailure(undefined),
      (error: unknown) => setFailure({ state: artifactPreviewState(error) }),
    );
  };
  const state: ArtifactPreviewState | undefined = listedFolder ? 'folder' : failure?.state;
  const copy = state
    ? artifactStateCopy(state, path, scope === 'artifacts' ? inFolder.length : undefined, t)
    : undefined;
  const retryAction = { label: t('artifact.state.retry', 'Try again'), onAction: retry, loading: failure?.retrying };
  const status =
    state && copy ? (
      <EmptyState
        tone={state === 'failed' ? 'error' : 'neutral'}
        icon={
          state === 'folder' ? (
            <FolderIcon size={20} />
          ) : state === 'denied' ? (
            <LockIcon size={20} />
          ) : state === 'offline' ? (
            <MonitorIcon size={20} />
          ) : state === 'missing' || state === 'failed' ? (
            <FileIcon size={20} />
          ) : undefined
        }
        title={copy.title}
        description={copy.description}
        action={
          state === 'folder' && inFolder.length > 0 && !showFiles
            ? { label: t('artifact.state.showFiles', 'Show files'), onAction: () => setShowFiles(true) }
            : state === 'failed'
              ? retryAction
              : undefined
        }
        secondaryAction={state === 'offline' ? retryAction : undefined}
      >
        {state === 'folder' && showFiles ? (
          <View style={styles.files}>
            {inFolder.map((entry) => (
              <ListRow
                key={entry.path}
                leading={<FileIcon size={16} />}
                title={entry.path.slice(requestPath.length + 1)}
                onPress={() => openPath(entry.path)}
              />
            ))}
          </View>
        ) : null}
      </EmptyState>
    ) : undefined;
  return (
    <FileViewer
      path={path}
      item={item}
      scopeKey={`${query === undefined ? '' : `${query}:`}${sessionId ?? ''}`}
      unavailable={sessionId === null ? t('artifact.ui.unavailable', 'The session is unavailable.') : undefined}
      status={status}
      loadPreview={(signal) =>
        fetchArtifactPreview(sessionId ?? '', requestPath, signal, scope).catch((error: unknown) => {
          // The viewer would show the raw message; the panel says what it means instead.
          if (!signal.aborted) setFailure({ state: artifactPreviewState(error) });
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        })
      }
      loadMedia={(signal) => fetchArtifactMedia(sessionId ?? '', path, signal, scope)}
      loadImage={sessionId === null ? undefined : (imagePath) => loadArtifactImage(sessionId, path, imagePath, scope)}
      prepareSave={(signal) => prepareArtifactSave(sessionId ?? '', path, signal, scope)}
      nativeSaveFile={props.nativeSaveFile}
      renderFilePreview={props.renderFilePreview}
      renderMediaPreview={props.renderMediaPreview}
      setTabHeader={props.setTabHeader}
      onOpenPath={openPath}
      note={
        scope === 'temporary' && sessionId !== null && state === undefined
          ? t('artifact.ui.temporaryReadOnly', 'Temporary scratch file (read-only). Save a copy to keep it.')
          : undefined
      }
      actions={(() => {
        if (scope === 'temporary') return undefined;
        const receipt =
          notice?.path === path && sessionId !== null ? (
            <InfoStrip
              message={moveNoticeCopy(notice, t)}
              actionLabel={props.openPage ? t('artifact.ui.openInSpace', 'Open in Space') : undefined}
              onAction={props.openPage ? () => props.openPage?.('space', notice.reference) : undefined}
              dismissLabel={t('artifact.ui.dismiss', 'Dismiss')}
              onDismiss={() => artifactMoveNotice.update(sessionId, () => null)}
            />
          ) : null;
        const canAct = scope === 'artifacts' && sessionId !== null && state === undefined;
        const hasMove = canAct && targets.length > 0;
        const hasShare = canAct && actions.share;
        const moveControl = hasMove ? (
          <ArtifactMoveAction
            label={name}
            spaces={targets}
            pendingSpace={move.pending ?? pendingMove?.space}
            confirm={move.confirm}
            error={move.error}
            onAsk={() => setMove({ confirm: true })}
            onCancel={() => setMove({})}
            onMove={(space) => void moveTo(space)}
          />
        ) : null;
        const shareControl = hasShare ? <ArtifactShareAction sessionId={sessionId} path={path} label={name} /> : null;
        if (!receipt && !moveControl && !shareControl) return undefined;
        if (!receipt && !shareControl && moveControl) return moveControl;
        if (!receipt && !moveControl && shareControl) return shareControl;
        return (
          <View style={styles.actionGroup}>
            {receipt}
            {shareControl}
            {moveControl}
          </View>
        );
      })()}
    />
  );
}

export function artifactTab(
  sessionId: string | null,
  path: string,
  scope: ArtifactScope = 'artifacts',
): Parameters<WebPluginSlotProps['openTransientTab']>[0] {
  return {
    id: `${scope === 'artifacts' ? '' : `${scope}:`}${artifactTabId(sessionId ?? '', path)}`,
    label: path.split('/').at(-1) ?? path,
    panel: (props) => <ArtifactPanel {...props} sessionId={sessionId} path={path} scope={scope} />,
  };
}

/** Moves a session file into a space after one confirmation. Personal is the primary choice; others sit beside it. */
export function ArtifactMoveAction({
  spaces,
  pendingSpace,
  confirm,
  error,
  label,
  onAsk,
  onCancel,
  onMove,
}: {
  spaces: readonly { id: string; label: string }[];
  /** The space a move is running to; only its button reads Moving. */
  pendingSpace?: string;
  confirm?: boolean;
  error?: string;
  /** The file's name. */
  label?: string;
  onAsk: () => void;
  onCancel: () => void;
  onMove: (space: string) => void;
}) {
  const t = useT();
  const pending = pendingSpace !== undefined;
  const name = label ?? t('artifact.ui.file', 'file');
  const spaceName = (space: { id: string; label: string }) =>
    space.id === 'personal' ? t('space.ui.personal', 'Personal') : space.label;
  const title =
    spaces.length === 1
      ? t('artifact.ui.moveTo', 'Move to {space}', { space: spaceName(spaces[0]!) })
      : t('artifact.ui.moveToSpace', 'Move to a space');
  return (
    <View style={styles.content}>
      {confirm || pending ? (
        <>
          <Text accessibilityRole="header" style={styles.question}>
            {spaces.length === 1
              ? t('artifact.ui.moveQuestion', 'Move {name} to {space}?', { name, space: spaceName(spaces[0]!) })
              : t('artifact.ui.moveQuestionAny', 'Move {name}?', { name })}
          </Text>
          <Text style={styles.meta}>
            {t(
              'artifact.ui.moveConsequence',
              '{name} will be available in every session. Links to it from this session stop working.',
              { name },
            )}
          </Text>
        </>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {confirm || pending ? (
        <>
          <Button variant="ghost" style={styles.minTouch} disabled={pending} onPress={onCancel}>
            {t('artifact.ui.cancel', 'Cancel')}
          </Button>
          {spaces.map((space) => (
            <Button
              key={space.id}
              variant={space.id === 'personal' ? 'primary' : 'outline'}
              style={styles.minTouch}
              disabled={pending}
              onPress={() => onMove(space.id)}
            >
              {pendingSpace === space.id
                ? t('artifact.ui.moving', 'Moving...')
                : t('artifact.ui.moveTo', 'Move to {space}', { space: spaceName(space) })}
            </Button>
          ))}
        </>
      ) : (
        <Button variant="outline" style={styles.minTouch} onPress={onAsk}>
          {title}
        </Button>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  actionGroup: { gap: theme.spacing(2) },
  content: { padding: theme.spacing(4), gap: theme.spacing(3) },
  files: { alignSelf: 'stretch' },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  question: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.text },
  error: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.red },
  minTouch: { minHeight: TOUCH_TARGET_MIN, minWidth: TOUCH_TARGET_MIN },
}));
