import { t, useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  type BadgeTone,
  BoxIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CloseIcon,
  Button,
  EditIcon,
  EmptyState,
  FileIcon,
  fontOf,
  type IconProps,
  ImageIcon,
  Input,
  KebabIcon,
  MessageIcon,
  NoteIcon,
  PaletteIcon,
  PlusIcon,
  PlayCircleIcon,
  PointerIcon,
  SectionLabel,
  SegmentedControl,
  Select,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SparklesIcon,
  Spinner,
  StepBackIcon,
  StepForwardIcon,
  selectionTick,
  Textarea,
  UndoIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import {
  type ComponentRef,
  type ComponentType,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  AccessibilityInfo,
  type LayoutChangeEvent,
  PanResponder,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CANVAS_ARTIFACT_PREFIX, CANVAS_TEMPORARY_PREFIX } from '../../../../../constants/infiniteCanvas';
import { CanvasDocumentError } from '../../../../../dataTypes/CanvasDocumentError';
import { CanvasMediaTooLarge, CanvasNativeApiError } from '../../../../../dataTypes/canvasNativeApiErrors';
import { CANVAS_MAX_LABEL_LENGTH, validateCanvasDocument } from '../../../../../schemas/canvasDocument';
import {
  addComment,
  isCanvasReferencePath,
  isCanvasRelativePath,
  boardBounds,
  nodeBox,
  removeComment,
  removeNodes,
  updateComment,
  type CanvasBoardComment,
  type CanvasBoardCommentAnchor,
  type CanvasBoardDocument,
  type CanvasBoardEdgeKind,
  type CanvasBoardPoint,
} from '../../../../../types/canvasBoard';
import { canvasNodeTypeSlot, type CanvasNodeTypeContribution } from '../../../../../types/canvasNodeType';
import { rankSuggestions, storyRefFrom } from '../_lib/canvasAddSuggestions';
import {
  nativePreviewSummary,
  sourceFor,
  fetchNativeCanvasHtml,
  fetchNativeCanvasMediaBytes,
  listNativeScopedPaths,
  type CanvasNativeApi,
  nativeCanvasApi,
  nativePreviewsInBatches,
  openInAuthorNative,
  saveNativeBoardCopy,
} from '../_lib/canvasBoardApi.native';
import {
  addCanvasNode,
  applyBoardHistory,
  boardCentre,
  boardSnapshot,
  type CanvasBoardSnapshot,
  type CanvasNewNode,
  resizeCanvasNode,
  emptyBoard,
  NEW_NOTE_TEXT,
  openablePath,
  setNoteText,
  snapshotChanged,
} from '../_lib/canvasBoardEdits';
import {
  canvasBoardLocal,
  canvasBoardLocalKey,
  type CanvasBoardMode,
  editCanvasBoardLocal,
  finishCanvasBoardSave,
  getCanvasBoardLocal,
  replaceCanvasBoardLocal,
  updateCanvasBoardLocal,
} from '../_lib/canvasBoardLocalStore.native';
import { canvasNativeChanges } from '../_lib/canvasChangedStore.native';
import {
  type CanvasNudge,
  type CanvasScreenSize,
  type CanvasViewport,
  centreOn,
  dragTo,
  fitViewport,
  nudge,
  OPEN_ZOOM,
  openViewport,
  pinchFocusPoint,
  toBoard,
  zoomAround,
} from '../_lib/canvasSpatial';
import {
  buildCanvasView,
  canvasFailureReason,
  canvasTemporaryFailureReason,
  commentTitle,
  connectNodes,
  type CanvasNodePreview,
  type CanvasPreviewSummary,
  type CanvasRelation,
  type CanvasView,
  type CanvasViewNode,
  connectTargets,
  formatTimecode,
  personSays,
  relabelNode,
  relationChip,
  relationSpoken,
  removeEdge,
  threadPrompt,
  type ThreadFilter,
  updateEdge,
} from '../_lib/canvasView';
import { CanvasPreviewImage, CanvasSpatialStage } from './CanvasSpatialStage.native';
// Type only: the web module never loads on the phone.
import type { ThreadActions } from './CanvasThreads';
import { ThreadRow, ThreadSheetBody, ThreadsList } from './CanvasThreads.native';

/**
 * The phone's board drawn in space. "Map" shows the cards where the file places them; "Sequences" steps through each
 * chain of sequence links with the rest dimmed; "Threads" lists the comments. Drag pans, pinch zooms, and tapping a
 * card opens a sheet to rename, connect, edit a note, delete, or open it. Arrange moves the tapped card by drag or by
 * 44pt nudge buttons.
 *
 * DESIGN PATTERNS:
 * - Presentational. The container owns loading, saving, history, and the change channel and passes callbacks in.
 * - The view owns Arrange and which sheet is open; viewport and board changes go through callbacks.
 * - A save conflict is a gentle rose ask with a Reload action, never a red error.
 *
 * AVOID:
 * - Hover affordances. Every control is a 44pt tap.
 */

export type { CanvasBoardMode } from '../_lib/canvasBoardLocalStore.native';

export interface CanvasMediaRef {
  scope: 'workspace' | 'artifacts' | 'temporary';
  path: string;
  kind: 'image' | 'video' | 'pdf';
  timeSeconds?: number;
}

export interface CanvasBoardViewProps {
  document: CanvasBoardDocument;
  previews?: Readonly<Record<string, CanvasNodePreview>>;
  /** A loadable image address for a media preview; without one the row shows a typed placeholder. */
  mediaUri?: (media: CanvasMediaRef) => string | undefined;
  mode: CanvasBoardMode;
  onModeChange: (mode: CanvasBoardMode) => void;
  viewport?: CanvasViewport;
  onViewportChange?: (viewport: CanvasViewport) => void;
  /** The node whose sheet is open. */
  selectedId?: string;
  onSelect: (nodeId: string | undefined) => void;
  writable?: boolean;
  sessionId?: string;
  nodeTypes?: readonly CanvasNodeTypeContribution[];
  previewHost?: Pick<WebPluginSlotProps, 'renderFilePreview' | 'renderMediaPreview' | 'nativeSaveFile'>;
  searchFiles?: CanvasNativeApi['searchFiles'];
  onAddCard?: (input: CanvasNewNode, at: CanvasBoardPoint) => string | undefined;
  saving?: boolean;
  /** Someone else saved first; autosave is paused until recovery. */
  conflict?: boolean;
  /** Saving stopped on a refusal a retry will not fix; the person reloads before editing again. */
  stopped?: boolean;
  /** A real failure, such as a save the server refused. */
  error?: string;
  onReload?: () => void;
  onSaveCopy?: () => void;
  onOpenCopy?: () => void;
  reloadBusy?: boolean;
  reloadError?: 'offline' | 'invalid';
  copyBusy?: boolean;
  copyError?: boolean;
  savedCopyPath?: string;
  /** Tries a stopped save once more. */
  onRetry?: () => void;
  onRelabel?: (nodeId: string, label: string) => void;
  onConnect?: (edge: { source: string; target: string; label?: string; kind: CanvasBoardEdgeKind }) => void;
  onRemoveEdge?: (edgeId: string) => void;
  onUpdateEdge?: (edgeId: string, change: { label?: string; kind?: CanvasBoardEdgeKind }) => void;
  onMove?: (nodeId: string, position: CanvasBoardPoint) => void;
  /** Adds a note centred on a board point and answers its id, so its sheet opens at once. */
  onAddNote?: (at: CanvasBoardPoint) => string | undefined;
  onDeleteNode?: (nodeId: string) => void;
  onNoteText?: (nodeId: string, text: string) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  canUndo?: boolean;
  canRedo?: boolean;
  /** Opens the session conversation; the Chat tool shows only when the host offers it. */
  openConversation?: () => void;
  onOpen?: (nodeId: string) => void;
  /** Applies a comment edit to the newest board; without it threads are read-only. */
  onEdit?: (change: (document: CanvasBoardDocument) => CanvasBoardDocument) => void;
  /** Saves the asked thread, then hands it to Po; rejects with the reason the person reads. */
  onAskPo?: (change: (document: CanvasBoardDocument) => CanvasBoardDocument, threadId: string) => Promise<void>;
  /** Story and test seed for the thread sheet and the Threads filter. */
  defaultThreads?: CanvasThreadSeed;
  /** Story and test seed for Arrange, a board sheet, the first fit, and the sequence step. */
  defaultSpatial?: CanvasSpatialSeed;
}

export type CanvasBoardSheet =
  | { kind: 'edge'; id: string }
  | { kind: 'cards' }
  | { kind: 'more' }
  | { kind: 'add' }
  | { kind: 'title' };

export interface CanvasSpatialSeed {
  arrange?: boolean;
  sheet?: CanvasBoardSheet;
  fit?: 'all';
  step?: number;
}

export interface CanvasThreadSeed {
  openThreadId?: string;
  draft?: { anchor: CanvasBoardCommentAnchor; body?: string };
  filter?: ThreadFilter;
}

const MODES = [
  {
    value: 'map',
    get label() {
      return t('infiniteCanvas.ui.map', 'Map');
    },
  },
  {
    value: 'sequences',
    get label() {
      return t('infiniteCanvas.ui.sequences', 'Sequences');
    },
  },
] as const;

const KINDS = [
  {
    value: 'link',
    get label() {
      return t('infiniteCanvas.ui.link', 'Link');
    },
  },
  {
    value: 'flow',
    get label() {
      return t('infiniteCanvas.ui.flow', 'Flow');
    },
  },
  {
    value: 'sequence',
    get label() {
      return t('infiniteCanvas.ui.sequence', 'Sequence');
    },
  },
] as const;

const TYPE_TONE: Record<string, BadgeTone> = { artifact: 'blue', story: 'violet', frame: 'cyan', note: 'teal' };
const TYPE_ICON: Record<string, ComponentType<IconProps>> = {
  artifact: FileIcon,
  story: PaletteIcon,
  frame: PlayCircleIcon,
  note: EditIcon,
};
const MEDIA_ICON: Record<CanvasMediaRef['kind'], ComponentType<IconProps>> = {
  image: ImageIcon,
  video: PlayCircleIcon,
  pdf: FileIcon,
};

const isMode = (value: string): value is CanvasBoardMode =>
  value === 'map' || value === 'sequences' || value === 'threads';
const isKind = (value: string): value is CanvasBoardEdgeKind =>
  value === 'link' || value === 'flow' || value === 'sequence';
/** The thread key of the one unsaved draft. */
const DRAFT = 'draft:new';
/** Until the stage reports its size, such as in tests, the board lays out for a common phone. */
const DEFAULT_SIZE: CanvasScreenSize = { width: 390, height: 600 };
/** Screen points a touch travels before it pans or drags instead of tapping. */
const DRAG_SLOP = 6;
/** Room the Arrange bar takes above the stage's bottom edge. */
const ARRANGE_BAR = 76;
const HISTORY_LIMIT = 50;
const NUDGES = [
  ['left', ChevronLeftIcon],
  ['up', ChevronUpIcon],
  ['down', ChevronDownIcon],
  ['right', ChevronRightIcon],
] as const;

const centreOf = (node: Parameters<typeof nodeBox>[0]): CanvasBoardPoint => {
  const box = nodeBox(node);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

function Thumbnail({
  node,
  summary,
  mediaUri,
  large = false,
}: {
  node: CanvasViewNode;
  summary: CanvasPreviewSummary;
  mediaUri?: CanvasBoardViewProps['mediaUri'];
  large?: boolean;
}) {
  const uri = summary.media && mediaUri?.(summary.media);
  const media = summary.media;
  const Icon = media ? MEDIA_ICON[media.kind] : (TYPE_ICON[node.type] ?? BoxIcon);
  // ponytail: the phone has no video or PDF rasteriser, so these say what they are; a server poster can replace this.
  const tag =
    media?.kind === 'video' ? formatTimecode(media.timeSeconds ?? 0) : media?.kind === 'pdf' ? 'PDF' : undefined;
  const fallback =
    large && summary.excerpt ? (
      <View style={[styles.previewLarge, styles.previewText]}>
        <Text style={styles.excerptLarge}>{summary.excerpt}</Text>
      </View>
    ) : (
      <View style={[large ? styles.previewLarge : styles.thumb, styles.placeholder]}>
        <Icon size={large ? 28 : 20} color="dim" />
        {tag ? <Text style={styles.detail}>{tag}</Text> : null}
      </View>
    );
  return uri ? (
    <CanvasPreviewImage uri={uri} style={large ? styles.previewLarge : styles.thumb} fallback={fallback} />
  ) : (
    fallback
  );
}

function Tool({
  label,
  Icon,
  selected = false,
  disabled = false,
  accessibilityLabel,
  onPress,
}: {
  label: string;
  Icon: ComponentType<IconProps>;
  selected?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.tool, selected && styles.toolSelected, disabled && styles.toolDisabled]}
    >
      <Icon size={18} color={selected ? 'green' : disabled ? 'faint' : 'text'} />
      <Text numberOfLines={1} style={[styles.toolLabel, selected && styles.toolLabelSelected]}>
        {label}
      </Text>
    </Pressable>
  );
}

function EdgeSheetBody({
  document,
  view,
  edgeId,
  editable,
  onUpdate,
  onRemove,
  onClose,
}: {
  document: CanvasBoardDocument;
  view: CanvasView;
  edgeId: string;
  editable: boolean;
  onUpdate?: CanvasBoardViewProps['onUpdateEdge'];
  onRemove?: (edgeId: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const edge = document.edges.find((entry) => entry.id === edgeId);
  const [label, setLabel] = useState(edge?.label ?? '');
  const [kind, setKind] = useState<CanvasBoardEdgeKind>(edge?.kind ?? 'link');
  if (edge === undefined) return null;
  const source = view.nodes[edge.source]?.title ?? edge.source;
  const target = view.nodes[edge.target]?.title ?? edge.target;
  const done = () => {
    if (editable && (label.trim() !== (edge.label ?? '') || kind !== (edge.kind ?? 'link'))) {
      onUpdate?.(edge.id, { label, kind });
    }
    onClose();
  };
  return (
    <>
      <SheetHeader closeLabel={t('infiniteCanvas.ui.closeConnection', 'Close connection')}>
        <SheetTitle>{t('infiniteCanvas.ui.connection', 'Connection')}</SheetTitle>
      </SheetHeader>
      <SheetBody style={styles.sheetBody}>
        <SheetDescription>{`${source} → ${target}`}</SheetDescription>
        {editable ? (
          <>
            <View style={styles.field}>
              <SectionLabel>{t('infiniteCanvas.ui.label', 'Label')}</SectionLabel>
              <View style={styles.well}>
                <Input
                  value={label}
                  onChangeText={setLabel}
                  placeholder={t('infiniteCanvas.ui.labelOptional', 'Label, optional')}
                  accessibilityLabel={t('infiniteCanvas.ui.connectionLabel', 'Connection label')}
                  variant="bare"
                  style={styles.wellInput}
                />
              </View>
            </View>
            <SegmentedControl
              accessibilityLabel={t('infiniteCanvas.ui.connectionKind', 'Connection kind')}
              options={KINDS}
              value={kind}
              onValueChange={(value) => isKind(value) && setKind(value)}
              style={styles.segment}
            />
            <View style={styles.actions}>
              <Button
                variant="danger-outline"
                style={styles.touch}
                onPress={() => {
                  onRemove?.(edge.id);
                  onClose();
                }}
              >
                {t('infiniteCanvas.ui.removeConnection', 'Remove connection')}
              </Button>
              <Button variant="primary" style={styles.touch} onPress={done}>
                {t('infiniteCanvas.ui.done', 'Done')}
              </Button>
            </View>
          </>
        ) : (
          <Text style={styles.detail}>
            {edge.label ?? KINDS.find((entry) => entry.value === (edge.kind ?? 'link'))?.label}
          </Text>
        )}
      </SheetBody>
    </>
  );
}

function RelationLine({
  relation,
  direction,
  writable,
  onGo,
  onRemove,
}: {
  relation: CanvasRelation;
  direction: 'outgoing' | 'incoming';
  writable: boolean;
  onGo: () => void;
  onRemove?: () => void;
}) {
  const t = useT();
  const chip = relationChip(relation, direction);
  const spoken = relationSpoken(relation, direction, t);
  return (
    <View style={styles.relation}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('infiniteCanvas.ui.value1Value2Connection', '{value1}, {value2} connection', {
          value1: spoken,
          value2: relation.kind,
        })}
        accessibilityHint={t('infiniteCanvas.ui.showsValue1', 'Shows {value1}', { value1: relation.title })}
        onPress={onGo}
        style={({ pressed }) => [styles.relationText, pressed && styles.rowPressed]}
      >
        <Text numberOfLines={1} style={styles.relationLabel}>
          {chip}
        </Text>
        <Text style={styles.meta}>{relation.kind}</Text>
      </Pressable>
      {writable && onRemove ? (
        <Button
          variant="ghost"
          size="icon-md"
          accessibilityLabel={t('infiniteCanvas.ui.removeConnectionToValue1', 'Remove connection to {value1}', {
            value1: relation.title,
          })}
          onPress={onRemove}
          style={styles.unlink}
        >
          <CloseIcon size={16} color="dim" />
        </Button>
      ) : null}
    </View>
  );
}

const INSPECT_LIMIT = 5 * 1024 * 1024;
const HTML_PATH = /\.html?$/iu;
const MEDIA_PATH =
  /\.(?:png|jpe?g|gif|svg|webp|avif|bmp|ico|heic|mp3|m4a|aac|wav|ogg|flac|opus|aif[cf]?|mp4|m4v|webm|mov|ogv|pdf)$/iu;
const CARD_SIZES = [
  { label: 'S', size: { width: 220, height: 150 } },
  { label: 'M', size: { width: 280, height: 200 } },
  { label: 'L', size: { width: 380, height: 280 } },
];

function InspectPreview({
  node,
  preview,
  sessionId,
  host,
}: {
  node: CanvasViewNode;
  preview?: CanvasNodePreview;
  sessionId?: string;
  host: NonNullable<CanvasBoardViewProps['previewHost']>;
}) {
  const t = useT();
  const request = useRef<AbortController | undefined>(undefined);
  const [payload, setPayload] = useState<
    { html: string } | { data: string; mimeType: string } | { file: CanvasMediaTooLarge['file'] }
  >();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => () => request.current?.abort(), []);
  const path = openablePath(node.node);
  const src = preview && 'src' in preview ? preview.src : path ? sourceFor(path) : undefined;
  const html = preview?.kind === 'html' || (src && HTML_PATH.test(src.path));
  const media = src && ((preview && 'src' in preview) || MEDIA_PATH.test(src.path));
  const supported = html ? host.renderFilePreview : media && host.renderMediaPreview;
  if (!supported || (!sessionId && preview?.kind !== 'html')) return null;
  const inspect = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setPayload(undefined);
    setError(undefined);
    setBusy(true);
    try {
      const result =
        preview?.kind === 'html'
          ? { html: preview.html }
          : sessionId && src
            ? html
              ? { html: await fetchNativeCanvasHtml(sessionId, src, signal) }
              : await fetchNativeCanvasMediaBytes(sessionId, src, INSPECT_LIMIT, signal)
            : undefined;
      if (!signal.aborted) setPayload(result);
    } catch (reason) {
      if (signal.aborted) return;
      if (reason instanceof CanvasMediaTooLarge) setPayload({ file: reason.file });
      else setError(t('infiniteCanvas.ui.inspectFailed', 'Could not load this preview.'));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const save = async (file: CanvasMediaTooLarge['file']) => {
    setBusy(true);
    setError(undefined);
    try {
      await host.nativeSaveFile?.(file);
    } catch {
      if (!file.signal.aborted) setError(t('infiniteCanvas.ui.saveFileFailed', 'Could not save this file.'));
    } finally {
      if (!file.signal.aborted) setBusy(false);
    }
  };
  return (
    <View style={styles.field}>
      {!payload ? (
        <Button variant="outline" style={styles.touch} disabled={busy} onPress={() => void inspect()}>
          {t('infiniteCanvas.ui.inspectPreview', 'Inspect preview')}
        </Button>
      ) : null}
      {busy ? <Spinner size="small" /> : null}
      {error ? <Text style={styles.detail}>{error}</Text> : null}
      {payload && 'html' in payload
        ? host.renderFilePreview?.({ key: node.id, html: payload.html, title: node.title })
        : null}
      {payload && 'data' in payload
        ? host.renderMediaPreview?.({
            key: node.id,
            data: payload.data,
            mimeType: payload.mimeType,
            title: node.title,
            ...(path ? { path } : {}),
          })
        : null}
      {payload && 'file' in payload ? (
        <>
          <Text style={styles.detail}>
            {t('infiniteCanvas.ui.inspectTooLarge', '{type}, {size} MiB. Too large to preview (5 MiB limit).', {
              type: payload.file.mimeType,
              size: (payload.file.size / (1024 * 1024)).toFixed(1),
            })}
          </Text>
          {host.nativeSaveFile ? (
            <Button variant="outline" style={styles.touch} disabled={busy} onPress={() => void save(payload.file)}>
              {t('infiniteCanvas.ui.saveFile', 'Save file')}
            </Button>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

const bareWorkspacePath = (path: string) => path.replace(/^workspace:/u, '');
const workspacePaths = (paths: string[]) => paths.map(bareWorkspacePath).filter(isCanvasRelativePath);

function AddCardSheetBody({
  sessionId,
  searchFiles,
  onAdd,
  onCancel,
}: {
  sessionId?: string;
  searchFiles?: CanvasNativeApi['searchFiles'];
  onAdd: (input: CanvasNewNode) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [filter, setFilter] = useState('all');
  const [value, setValue] = useState('');
  const [temporary, setTemporary] = useState<string[]>([]);
  const [artifacts, setArtifacts] = useState<string[]>([]);
  const [workspace, setWorkspace] = useState<string[]>([]);
  const [stories, setStories] = useState<string[]>([]);
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async (scope: 'temporary' | 'artifacts', apply: (paths: string[]) => void) => {
      try {
        const paths = await listNativeScopedPaths(sessionId, scope, signal);
        if (!signal.aborted) apply(paths);
      } catch {
        // Drop stale suggestions for this scope; manual entry remains available.
        if (!signal.aborted) apply([]);
      }
    };
    void load('temporary', setTemporary);
    void load('artifacts', setArtifacts);
    return () => controller.abort();
  }, [sessionId]);
  useEffect(() => {
    if (!searchFiles) return;
    const controller = new AbortController();
    const { signal } = controller;
    void searchFiles('.stories.', signal)
      .then((paths) => {
        if (!signal.aborted)
          setStories(rankSuggestions('story', '', [], workspacePaths(paths)).map(({ path }) => path));
      })
      .catch(() => {
        if (!signal.aborted) setStories([]);
      });
    return () => controller.abort();
  }, [searchFiles]);
  useEffect(() => {
    if (!searchFiles || (filter !== 'all' && filter !== 'workspace' && filter !== 'story')) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(
      () => {
        void searchFiles(value.trim(), signal)
          .then((paths) => {
            if (!signal.aborted) setWorkspace(workspacePaths(paths));
          })
          .catch(() => {
            if (!signal.aborted) setWorkspace([]);
          });
      },
      value ? 150 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchFiles, value, filter]);
  const labels = {
    all: t('infiniteCanvas.ui.all', 'All'),
    temporary: t('infiniteCanvas.ui.temporary', 'Temporary'),
    artifact: t('infiniteCanvas.ui.artifact', 'Artifact'),
    workspace: t('infiniteCanvas.ui.workspace', 'Workspace'),
    note: t('infiniteCanvas.ui.note', 'Note'),
    story: t('infiniteCanvas.ui.story', 'Story'),
  };
  const query = value.trim();
  const path =
    filter === 'temporary' && !query.startsWith(CANVAS_TEMPORARY_PREFIX)
      ? `${CANVAS_TEMPORARY_PREFIX}${query}`
      : filter === 'artifact' && !query.startsWith(CANVAS_ARTIFACT_PREFIX)
        ? `${CANVAS_ARTIFACT_PREFIX}${query}`
        : query;
  const story = filter === 'story';
  const valid =
    filter === 'note' ||
    (isCanvasReferencePath(path) && ((filter !== 'workspace' && !story) || isCanvasRelativePath(path)));
  const suggestions =
    filter === 'note'
      ? []
      : rankSuggestions(
          story ? 'story' : 'artifact',
          query,
          artifacts,
          story ? [...workspace, ...stories] : workspace,
          temporary,
        ).filter(({ source }) => filter === 'all' || story || source === filter);
  return (
    <>
      <SheetHeader dismissible={false}>
        <SheetTitle>{t('infiniteCanvas.ui.addCard', 'Add card')}</SheetTitle>
      </SheetHeader>
      <SheetBody style={styles.sheetBody}>
        <View style={styles.chips}>
          {Object.entries(labels)
            .filter(([scope]) => scope !== 'story' || stories.length > 0)
            .map(([scope, label]) => (
              <Button
                key={scope}
                variant={filter === scope ? 'secondary' : 'outline'}
                style={styles.touch}
                accessibilityState={{ selected: filter === scope }}
                onPress={() => {
                  setFilter(scope);
                  setValue('');
                }}
              >
                {label}
              </Button>
            ))}
        </View>
        {filter !== 'note' ? (
          <Input
            value={value}
            onChangeText={(path) => setValue(bareWorkspacePath(path))}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={t('infiniteCanvas.ui.cardPath', 'Card path')}
            placeholder={t('infiniteCanvas.ui.searchFilesOrPasteAPath', 'Search files or paste a path')}
          />
        ) : null}
        <View style={styles.chips}>
          <Button
            variant="primary"
            style={styles.touch}
            disabled={!valid}
            onPress={() => {
              if (!valid) return;
              onAdd(
                filter === 'note'
                  ? { type: 'note', text: NEW_NOTE_TEXT }
                  : story
                    ? { type: 'story', ref: storyRefFrom(path) }
                    : { type: 'artifact', ref: { path } },
              );
            }}
          >
            {t('infiniteCanvas.ui.addCard', 'Add card')}
          </Button>
          <Button variant="outline" style={styles.touch} onPress={onCancel}>
            {t('infiniteCanvas.ui.cancel', 'Cancel')}
          </Button>
        </View>
        {suggestions.map(({ path, source }) => (
          <Pressable
            key={path}
            accessibilityRole="button"
            accessibilityState={{ selected: value === path }}
            onPress={() => setValue(path)}
            style={[styles.suggestion, value === path && styles.toolSelected]}
          >
            <Text style={[styles.path, styles.grow]}>{path}</Text>
            <Badge tone="neutral">{labels[source]}</Badge>
          </Pressable>
        ))}
      </SheetBody>
    </>
  );
}

function TitleSheetBody({
  title,
  onSave,
  onCancel,
}: {
  title: string;
  onSave: (title: string) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [text, setText] = useState(title);
  const trimmed = text.trim();
  return (
    <>
      <SheetHeader closeLabel={t('infiniteCanvas.ui.closeTitleEditor', 'Close title editor')}>
        <SheetTitle>{t('infiniteCanvas.ui.editBoardTitle', 'Edit board title')}</SheetTitle>
      </SheetHeader>
      <SheetBody style={styles.sheetBody}>
        <Input
          value={text}
          onChangeText={setText}
          maxLength={CANVAS_MAX_LABEL_LENGTH}
          accessibilityLabel={t('infiniteCanvas.ui.boardTitle', 'Board title')}
        />
        <View style={styles.chips}>
          <Button
            variant="primary"
            style={styles.touch}
            disabled={!trimmed || trimmed === title}
            onPress={() => onSave(trimmed)}
          >
            {t('infiniteCanvas.ui.saveTitle', 'Save title')}
          </Button>
          <Button variant="outline" style={styles.touch} onPress={onCancel}>
            {t('infiniteCanvas.ui.cancel', 'Cancel')}
          </Button>
        </View>
      </SheetBody>
    </>
  );
}

function NodeSheetBody({
  view,
  node,
  summary,
  props,
  locked,
  threads,
}: {
  view: CanvasView;
  node: CanvasViewNode;
  summary: CanvasPreviewSummary;
  props: CanvasBoardViewProps;
  locked: 'conflict' | 'stopped' | 'readonly' | undefined;
  /** The card's live threads; `onAdd` is absent while the board cannot change. */
  threads: {
    comments: readonly CanvasBoardComment[];
    titleOf: (comment: CanvasBoardComment) => string;
    onPick: (id: string) => void;
    onAdd?: () => void;
  };
}) {
  const t = useT();
  const writable = locked === undefined;
  const [label, setLabel] = useState(node.node.label ?? '');
  const [text, setText] = useState(node.node.text ?? '');
  const [target, setTarget] = useState<string>();
  const [edgeLabel, setEdgeLabel] = useState('');
  const [kind, setKind] = useState<CanvasBoardEdgeKind>('link');
  const reference = node.node.ref?.path ?? node.node.ref?.storyPath;
  const isNote = node.type === 'note';
  const targets = connectTargets(view, node.id).map((entry) => ({
    value: entry.id,
    label: entry.title,
    detail: entry.type,
  }));
  const connect = () => {
    if (target === undefined) return;
    const trimmed = edgeLabel.trim();
    props.onConnect?.({ source: node.id, target, kind, ...(trimmed ? { label: trimmed } : {}) });
    setTarget(undefined);
    setEdgeLabel('');
  };
  return (
    <>
      <SheetHeader closeLabel={t('infiniteCanvas.ui.closeDetails', 'Close details')}>
        <SheetTitle>{node.title}</SheetTitle>
      </SheetHeader>
      <SheetBody style={styles.sheetBody}>
        <View style={styles.sheetMeta}>
          <Badge tone={TYPE_TONE[node.type] ?? 'neutral'} size="xs">
            {node.type}
          </Badge>
          {reference ? (
            <SheetDescription numberOfLines={1} style={styles.path}>
              {reference}
            </SheetDescription>
          ) : null}
        </View>
        {isNote && writable && props.onNoteText ? (
          <View style={styles.field}>
            <Textarea
              value={text}
              onChangeText={setText}
              accessibilityLabel={t('infiniteCanvas.ui.noteText', 'Note text')}
              style={styles.noteField}
            />
            <Button
              variant="outline"
              style={styles.touch}
              disabled={text.trim() === '' || text === (node.node.text ?? '')}
              onPress={() => props.onNoteText?.(node.id, text)}
            >
              {t('infiniteCanvas.ui.saveNote', 'Save note')}
            </Button>
          </View>
        ) : (
          <Thumbnail node={node} summary={summary} mediaUri={props.mediaUri} large />
        )}
        {summary.unavailable ? <Text style={styles.detail}>{summary.unavailable}</Text> : null}
        {openablePath(node.node) === undefined ? null : (
          <Button variant="primary" style={styles.touch} onPress={() => props.onOpen?.(node.id)}>
            {t('infiniteCanvas.ui.openFile', 'Open file')}
          </Button>
        )}

        {props.previewHost ? (
          <InspectPreview
            node={node}
            preview={props.previews?.[node.id]}
            sessionId={props.sessionId}
            host={props.previewHost}
          />
        ) : null}
        {writable && props.onEdit ? (
          <View style={styles.field}>
            <SectionLabel>{t('infiniteCanvas.ui.cardSize', 'Card size')}</SectionLabel>
            <View style={styles.chips}>
              {[...CARD_SIZES, { label: t('infiniteCanvas.ui.resetCardSize', 'Reset'), size: undefined }].map(
                ({ label, size }) => (
                  <Button
                    key={label}
                    variant="outline"
                    style={styles.touch}
                    onPress={() => props.onEdit?.((doc) => resizeCanvasNode(doc, node.id, size))}
                  >
                    {label}
                  </Button>
                ),
              )}
            </View>
          </View>
        ) : null}
        {writable ? (
          <View style={styles.field}>
            <SectionLabel>{t('infiniteCanvas.ui.label', 'Label')}</SectionLabel>
            <View style={styles.well}>
              <Input
                value={label}
                onChangeText={setLabel}
                placeholder={node.title}
                accessibilityLabel={t('infiniteCanvas.ui.labelForValue1', 'Label for {value1}', { value1: node.title })}
                returnKeyType="done"
                variant="bare"
                style={styles.wellInput}
              />
            </View>
            <Button
              variant="outline"
              style={styles.touch}
              disabled={label.trim() === (node.node.label ?? '')}
              onPress={() => props.onRelabel?.(node.id, label)}
            >
              {t('infiniteCanvas.ui.saveLabel', 'Save label')}
            </Button>
          </View>
        ) : null}

        <View style={styles.field}>
          <SectionLabel>{t('infiniteCanvas.ui.comments', 'Comments')}</SectionLabel>
          {threads.comments.length === 0 ? (
            <Text style={styles.detail}>{t('infiniteCanvas.ui.noOpenComments', 'No open comments.')}</Text>
          ) : null}
          {threads.comments.map((comment) => (
            <ThreadRow
              key={comment.id}
              comment={comment}
              title={threads.titleOf(comment)}
              onPress={() => threads.onPick(comment.id)}
            />
          ))}
          {threads.onAdd ? (
            <Button variant="outline" style={styles.touch} onPress={threads.onAdd}>
              {t('infiniteCanvas.ui.addComment', 'Add comment')}
            </Button>
          ) : null}
        </View>

        <View style={styles.field}>
          <SectionLabel>{t('infiniteCanvas.ui.connections', 'Connections')}</SectionLabel>
          {node.outgoing.length + node.incoming.length === 0 ? (
            <Text style={styles.detail}>{t('infiniteCanvas.ui.notConnectedYetSentence', 'Not connected yet.')}</Text>
          ) : null}
          {node.outgoing.map((relation) => (
            <RelationLine
              key={`out-${relation.edgeId}`}
              relation={relation}
              direction="outgoing"
              writable={writable}
              onGo={() => props.onSelect(relation.nodeId)}
              onRemove={() => props.onRemoveEdge?.(relation.edgeId)}
            />
          ))}
          {node.incoming.map((relation) => (
            <RelationLine
              key={`in-${relation.edgeId}`}
              relation={relation}
              direction="incoming"
              writable={writable}
              onGo={() => props.onSelect(relation.nodeId)}
              onRemove={() => props.onRemoveEdge?.(relation.edgeId)}
            />
          ))}
        </View>

        {writable && targets.length ? (
          <View style={styles.field}>
            <SectionLabel>{t('infiniteCanvas.ui.connectTo', 'Connect to')}</SectionLabel>
            <Select
              title={t('infiniteCanvas.ui.connectValue1To', 'Connect {value1} to', { value1: node.title })}
              placeholder={t('infiniteCanvas.ui.chooseACard', 'Choose a card')}
              options={targets}
              value={target}
              onValueChange={setTarget}
              searchPlaceholder={t('infiniteCanvas.ui.findACard', 'Find a card')}
              style={[styles.well, styles.picker]}
            />
            <View style={styles.well}>
              <Input
                value={edgeLabel}
                onChangeText={setEdgeLabel}
                placeholder={t('infiniteCanvas.ui.labelOptional', 'Label, optional')}
                accessibilityLabel={t('infiniteCanvas.ui.connectionLabel', 'Connection label')}
                variant="bare"
                style={styles.wellInput}
              />
            </View>
            <SegmentedControl
              accessibilityLabel={t('infiniteCanvas.ui.connectionKind', 'Connection kind')}
              options={KINDS}
              value={kind}
              onValueChange={(value) => isKind(value) && setKind(value)}
              style={styles.segment}
            />
            <Button variant="outline" style={styles.touch} disabled={target === undefined} onPress={connect}>
              {t('infiniteCanvas.ui.connect', 'Connect')}
            </Button>
          </View>
        ) : null}
        {writable && props.onDeleteNode ? (
          <Button
            variant="danger-outline"
            style={styles.touch}
            accessibilityLabel={t('infiniteCanvas.ui.removeFromBoardA11y', 'Remove from board (file stays untouched)')}
            onPress={() => {
              props.onDeleteNode?.(node.id);
              props.onSelect(undefined);
            }}
          >
            {t('infiniteCanvas.ui.removeFromBoard', 'Remove from board')}
          </Button>
        ) : null}
        {locked === 'readonly' ? (
          <Text style={styles.detail}>
            {t(
              'infiniteCanvas.ui.thisBoardIsReadOnlyHereOpenItInAuthorToChangeIt',
              'This board is read-only here. Open it in Author to change it.',
            )}
          </Text>
        ) : null}
      </SheetBody>
    </>
  );
}

function CanvasRecovery(props: CanvasBoardViewProps) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const { conflict, copyBusy, copyError, reloadBusy, reloadError, savedCopyPath } = props;
  return (
    <View style={conflict ? styles.ask : styles.failure} accessibilityRole="alert">
      <Text style={styles.askText}>
        {conflict
          ? t(
              'infiniteCanvas.ui.conflictPaused',
              'Po paused saving so nothing is overwritten. Your local draft is still here.',
            )
          : t(
              'infiniteCanvas.ui.savingStoppedYourLastChangeIsStillOnThisPhoneNotInTheFile',
              'Saving stopped. Your last change is still on this phone, not in the file.',
            )}
      </Text>
      {copyError ? (
        <Text style={styles.askText}>
          {t('infiniteCanvas.ui.copyFailed', 'Could not save copy. Your local edits are still intact and paused.')}
        </Text>
      ) : null}
      {reloadError ? (
        <Text style={styles.askText}>
          {reloadError === 'offline'
            ? t(
                'infiniteCanvas.ui.reloadOffline',
                'Could not reload latest board (host offline). Your local edits are still preserved.',
              )
            : t(
                'infiniteCanvas.ui.reloadFailed',
                'Could not reload latest board. Your local edits are still preserved.',
              )}
        </Text>
      ) : null}
      {savedCopyPath ? (
        <Text style={styles.askText}>
          {t('infiniteCanvas.ui.copySaved', 'Draft saved as {path}.', { path: savedCopyPath })}
        </Text>
      ) : null}
      {reloadBusy ? (
        <Text style={styles.askText}>
          {t('infiniteCanvas.ui.reloadingBoard', 'Loading the latest version. Your draft is still here.')}
        </Text>
      ) : null}
      <View style={styles.actions}>
        {savedCopyPath ? (
          <Button variant="primary" style={styles.touch} onPress={props.onOpenCopy}>
            {t('infiniteCanvas.ui.openSavedCopy', 'Open saved copy')}
          </Button>
        ) : props.onSaveCopy ? (
          <Button variant="primary" style={styles.touch} disabled={copyBusy} onPress={props.onSaveCopy}>
            {copyError
              ? t('infiniteCanvas.ui.retrySaveCopy', 'Retry save a copy')
              : t('infiniteCanvas.ui.saveCopy', 'Save a copy')}
          </Button>
        ) : null}
        {!confirming && props.onReload ? (
          <Button
            variant="danger-outline"
            style={styles.touch}
            disabled={reloadBusy}
            onPress={() => (reloadError ? props.onReload?.() : setConfirming(true))}
          >
            {reloadError ? t('infiniteCanvas.ui.retryReload', 'Retry reload') : t('infiniteCanvas.ui.reload', 'Reload')}
          </Button>
        ) : null}
        {!conflict && !reloadBusy && props.onRetry ? (
          <Button variant="outline" style={styles.touch} onPress={props.onRetry}>
            {t('infiniteCanvas.ui.tryAgain', 'Try again')}
          </Button>
        ) : null}
      </View>
      {confirming ? (
        <View>
          <Text style={styles.askText}>
            {t(
              'infiniteCanvas.ui.confirmDiscard',
              'Discard your unsaved local edits and load the latest version from disk?',
            )}
          </Text>
          <View style={styles.actions}>
            <Button
              variant="danger-outline"
              style={styles.touch}
              onPress={() => {
                setConfirming(false);
                props.onReload?.();
              }}
            >
              {t('infiniteCanvas.ui.discardAndReload', 'Discard & reload')}
            </Button>
            <Button variant="outline" style={styles.touch} onPress={() => setConfirming(false)}>
              {t('infiniteCanvas.ui.keepDraft', 'Keep draft')}
            </Button>
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** The phone's spatial view of one board. */
export function CanvasBoardView(props: CanvasBoardViewProps) {
  const t = useT();
  const { document, previews, mediaUri, mode, onModeChange, selectedId, onSelect, defaultThreads } = props;
  const view = useMemo(() => buildCanvasView(document, t), [document, t]);
  const summaries = useMemo(() => {
    const entries: Record<string, CanvasPreviewSummary> = {};
    for (const node of document.nodes) entries[node.id] = nativePreviewSummary(node, previews?.[node.id]);
    return entries;
  }, [document, previews]);
  const selected = selectedId === undefined ? undefined : view.nodes[selectedId];
  const comments = document.comments ?? [];
  const live = comments.filter((comment) => comment.status !== 'resolved');
  const byNode = new Map<string, CanvasBoardComment[]>();
  for (const comment of live) {
    if (comment.anchor.kind !== 'node') continue;
    byNode.set(comment.anchor.nodeId, [...(byNode.get(comment.anchor.nodeId) ?? []), comment]);
  }
  const locked =
    props.conflict && !props.reloadBusy
      ? 'conflict'
      : props.stopped && !props.reloadBusy
        ? 'stopped'
        : props.writable === false
          ? 'readonly'
          : undefined;
  const editing = locked === undefined && props.onEdit !== undefined;
  const titleOf = (comment: CanvasBoardComment) => commentTitle(document, comment.anchor, t);

  const [threadKey, setThreadKey] = useState(defaultThreads?.draft ? DRAFT : defaultThreads?.openThreadId);
  const [draft, setDraft] = useState(defaultThreads?.draft?.anchor);
  const [bodies, setBodies] = useState<Record<string, string>>({ [DRAFT]: defaultThreads?.draft?.body ?? '' });
  const [filter, setFilter] = useState<ThreadFilter>(defaultThreads?.filter ?? 'active');
  const [asking, setAsking] = useState<string>();
  const [threadError, setThreadError] = useState<{ id: string; message: string }>();

  const openThread = (id: string) => {
    setThreadKey(id);
    setThreadError(undefined);
  };
  const closeThread = () => {
    setThreadKey(undefined);
    setThreadError(undefined);
  };
  const clearDraft = () => {
    setDraft(undefined);
    setBodies((current) => ({ ...current, [DRAFT]: '' }));
  };
  const startDraft = (anchor: CanvasBoardCommentAnchor) => {
    // A new spot starts a fresh draft; the same spot keeps what the person already typed.
    if (JSON.stringify(anchor) !== JSON.stringify(draft)) setBodies((current) => ({ ...current, [DRAFT]: '' }));
    setDraft(anchor);
    openThread(DRAFT);
  };
  const askPo = async (change: (current: CanvasBoardDocument) => CanvasBoardDocument, id: string) => {
    setThreadError(undefined);
    if (props.onAskPo === undefined) {
      props.onEdit?.(change);
      return true;
    }
    setAsking(id);
    try {
      await props.onAskPo(change, id);
      return true;
    } catch (error) {
      setThreadError({ id, message: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      setAsking(undefined);
    }
  };
  const actionsFor = (comment: CanvasBoardComment | undefined): ThreadActions => {
    const edit = (change: (current: CanvasBoardDocument) => CanvasBoardDocument) => {
      if (editing) props.onEdit?.(change);
    };
    const update = (patch: Parameters<typeof updateComment>[2]) => {
      if (comment) edit((current) => updateComment(current, comment.id, patch));
    };
    /** Turns the draft into a saved thread and keeps the sheet on it. */
    const keepDraft = (body: string, status: 'open' | 'asked') => {
      if (draft === undefined || !editing) return undefined;
      const added = addComment(document, draft, personSays(body), status);
      clearDraft();
      setThreadKey(added.id);
      return added;
    };
    return {
      save: (body) => {
        if (!body) return;
        if (comment) return update({ status: 'open', message: personSays(body) });
        const added = keepDraft(body, 'open');
        if (added) edit(() => added.document);
      },
      ask: async (body) => {
        if (!editing) return false;
        if (comment === undefined) {
          const added = body ? keepDraft(body, 'asked') : undefined;
          return added ? askPo(() => added.document, added.id) : false;
        }
        const message = body ? { message: personSays(body) } : {};
        return askPo((current) => updateComment(current, comment.id, { status: 'asked', ...message }), comment.id);
      },
      note: (body) => {
        if (body) update({ message: personSays(body) });
      },
      resolve: () => {
        update({ status: 'resolved' });
        closeThread();
      },
      reopen: () => update({ status: 'open' }),
      remove: () => {
        if (comment) edit((current) => removeComment(current, comment.id));
        closeThread();
      },
      discard: () => {
        clearDraft();
        closeThread();
      },
    };
  };
  const openComment =
    threadKey === undefined || threadKey === DRAFT ? undefined : comments.find((entry) => entry.id === threadKey);
  const threadAnchor = openComment?.anchor ?? (threadKey === DRAFT ? draft : undefined);
  const editable = locked === undefined;
  const seed = props.defaultSpatial;
  const [arranging, setArrange] = useState(seed?.arrange ?? false);
  const arrange = editable && arranging;
  const [reduceMotion, setReduceMotion] = useState(true);
  useEffect(() => {
    const info = AccessibilityInfo;
    if (!info?.isReduceMotionEnabled) return;
    let active = true;
    void info
      .isReduceMotionEnabled()
      .then((enabled) => {
        if (active) setReduceMotion(enabled);
      })
      .catch(() => {
        if (active) setReduceMotion(true);
      });
    const subscription = info.addEventListener?.('reduceMotionChanged', setReduceMotion);
    return () => {
      active = false;
      subscription?.remove();
    };
  }, []);
  useEffect(() => {
    if (!editable) {
      setArrange(false);
      setSheet((current) => (current?.kind === 'add' || current?.kind === 'title' ? undefined : current));
    }
  }, [editable]);
  const [sheet, setSheet] = useState<CanvasBoardSheet | undefined>(seed?.sheet);
  const [size, setSize] = useState<CanvasScreenSize>();
  const [localViewport, setLocalViewport] = useState<CanvasViewport>();
  const setMoved = props.onViewportChange ?? setLocalViewport;
  const [drag, setDrag] = useState<CanvasBoardPoint>();
  const [step, setStep] = useState(seed?.step ?? 0);
  const stage = size ?? DEFAULT_SIZE;

  const flatSteps = view.sequences.flatMap((sequence, index) =>
    sequence.steps.map((entry, position) => ({ sequence: index, position, nodeId: entry.nodeId })),
  );
  const current = flatSteps[Math.min(step, flatSteps.length - 1)];
  const sequence = current === undefined ? undefined : view.sequences[current.sequence];
  const sequenceMode = mode === 'sequences' && sequence !== undefined;
  const focusOn = (nodeId: string | undefined, from: CanvasViewport): CanvasViewport | undefined => {
    const node = document.nodes.find((entry) => entry.id === nodeId);
    return node === undefined ? undefined : centreOn(from, centreOf(node), stage);
  };
  const startViewport = (): CanvasViewport => {
    if (sequenceMode) {
      const focused = focusOn(current?.nodeId, { x: 0, y: 0, zoom: OPEN_ZOOM });
      if (focused) return focused;
    }
    const all = boardBounds(document.nodes);
    if (seed?.fit === 'all' && all) return fitViewport(all, stage);
    const first = new Set(view.groups[0]?.nodeIds ?? []);
    return openViewport(
      document.nodes.filter((node) => first.has(node.id)),
      stage,
    );
  };
  const viewport = props.viewport ?? localViewport ?? startViewport();
  const dragId = arrange ? selectedId : undefined;
  const dragged = dragId === undefined ? undefined : document.nodes.find((node) => node.id === dragId);
  const shown = useMemo(
    () =>
      drag && dragId
        ? {
            ...document,
            nodes: document.nodes.map((node) =>
              node.id === dragId ? { ...node, position: dragTo(node.position, drag, viewport.zoom) } : node,
            ),
          }
        : document,
    [document, drag, dragId, viewport.zoom],
  );

  const stageRef = useRef<ComponentRef<typeof View>>(null);
  const stageOrigin = useRef<CanvasBoardPoint | undefined>(undefined);
  const measureStage = useCallback(() => {
    stageRef.current?.measureInWindow?.((x, y, width, height) => {
      stageOrigin.current = width > 0 && height > 0 ? { x, y } : undefined;
    });
  }, []);

  // The responder outlives renders, so it reads the newest values from here.
  const latest = useRef({ viewport, dragId, document, onMove: props.onMove, stage, setMoved, reduceMotion });
  latest.current = { viewport, dragId, document, onMove: props.onMove, stage, setMoved, reduceMotion };
  const responder = useMemo(() => {
    let start: CanvasViewport | undefined;
    let pinch:
      | { distance: number; start: CanvasViewport; focus: CanvasBoardPoint; origin: CanvasBoardPoint | undefined }
      | undefined;
    const end = (_event: unknown, gesture: { dx: number; dy: number }) => {
      const { dragId: id, document: board, onMove, viewport: at } = latest.current;
      const node = id === undefined ? undefined : board.nodes.find((entry) => entry.id === id);
      if (node && onMove && !pinch) {
        const position = dragTo(node.position, { x: gesture.dx, y: gesture.dy }, at.zoom);
        if (position.x !== node.position.x || position.y !== node.position.y) {
          if (!latest.current.reduceMotion) selectionTick();
          onMove(node.id, position);
        }
      }
      setDrag(undefined);
      start = undefined;
      pinch = undefined;
    };
    const wants = (_event: unknown, gesture: { dx: number; dy: number; numberActiveTouches: number }) =>
      gesture.numberActiveTouches > 1 || Math.abs(gesture.dx) + Math.abs(gesture.dy) > DRAG_SLOP;
    return PanResponder.create({
      onMoveShouldSetPanResponder: wants,
      onMoveShouldSetPanResponderCapture: wants,
      onPanResponderGrant: () => {
        measureStage();
        start = latest.current.viewport;
      },
      onPanResponderMove: (event, gesture) => {
        const [a, b] = event.nativeEvent.touches;
        if (a && b) {
          const distance = Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
          // Keep the coordinate basis stable if the native measurement arrives mid-gesture.
          const origin = pinch ? pinch.origin : stageOrigin.current;
          const focus = pinchFocusPoint(
            { x: a.pageX, y: a.pageY },
            { x: b.pageX, y: b.pageY },
            origin,
            latest.current.stage,
          );
          if (pinch === undefined) {
            pinch = { distance: Math.max(distance, 1), start: latest.current.viewport, focus, origin };
            setDrag(undefined);
          }
          const zoomed = zoomAround(pinch.start, Math.max(distance, 1) / pinch.distance, pinch.focus);
          latest.current.setMoved({
            ...zoomed,
            x: zoomed.x + focus.x - pinch.focus.x,
            y: zoomed.y + focus.y - pinch.focus.y,
          });
          return;
        }
        if (pinch) return;
        if (latest.current.dragId) setDrag({ x: gesture.dx, y: gesture.dy });
        else if (start) latest.current.setMoved({ ...start, x: start.x + gesture.dx, y: start.y + gesture.dy });
      },
      onPanResponderRelease: end,
      onPanResponderTerminate: () => {
        setDrag(undefined);
        pinch = undefined;
        start = undefined;
      },
    });
  }, [measureStage]);

  const centrePoint = () => {
    const point = toBoard(viewport, { x: stage.width / 2, y: stage.height / 2 });
    return { x: Math.round(point.x), y: Math.round(point.y) };
  };
  const goStep = (next: number) => {
    const index = Math.max(0, Math.min(flatSteps.length - 1, next));
    setStep(index);
    const focused = focusOn(flatSteps[index]?.nodeId, viewport);
    if (focused) setMoved(focused);
  };
  const changeMode = (next: CanvasBoardMode) => {
    if (next === 'sequences') {
      const focused = focusOn(current?.nodeId, viewport);
      if (focused) setMoved(focused);
    }
    if (next !== mode && !reduceMotion) selectionTick();
    onModeChange(next);
  };
  const toggleArrange = () => {
    if (!editable) return;
    if (!reduceMotion) selectionTick();
    setArrange((on) => !on);
    onSelect(undefined);
  };
  const addNote = () => {
    if (!editable) return;
    const id = props.onAddNote?.(centrePoint());
    if (id === undefined) return;
    setArrange(false);
    onSelect(id);
  };
  const openBoardSheet = (next: CanvasBoardSheet) => {
    onSelect(undefined);
    setSheet(next);
  };
  const zoomBy = (factor: number) =>
    setMoved(zoomAround(viewport, factor, { x: stage.width / 2, y: stage.height / 2 }));
  const fitAll = () => {
    const all = boardBounds(document.nodes);
    if (all) setMoved(fitViewport(all, stage));
  };
  const onStage = (event: LayoutChangeEvent) => {
    measureStage();
    const { width, height } = event.nativeEvent.layout;
    setSize((previous) => (previous?.width === width && previous.height === height ? previous : { width, height }));
  };

  const nodeSheet = selected !== undefined && !arrange;
  const sheetOpen = threadAnchor !== undefined || nodeSheet || sheet !== undefined;
  /** One level at a time: a thread opened from a card's sheet closes back to that card. */
  const closeSheet = () => {
    if (threadAnchor !== undefined) closeThread();
    else if (nodeSheet) onSelect(undefined);
    else setSheet(undefined);
  };

  const status = props.saving
    ? undefined
    : locked === 'readonly'
      ? t('infiniteCanvas.ui.readOnly', 'Read only')
      : locked === undefined && !props.conflict && !props.stopped
        ? t('infiniteCanvas.ui.saved', 'Saved')
        : t('infiniteCanvas.ui.notSaved', 'Not saved');

  const body = () => {
    if (mode === 'threads') {
      return (
        <ScrollView contentContainerStyle={styles.content}>
          <ThreadsList
            comments={comments}
            titleOf={titleOf}
            filter={filter}
            onFilter={setFilter}
            {...(editing ? { onAdd: () => startDraft({ kind: 'point', ...boardCentre(document) }) } : {})}
            onPick={openThread}
          />
        </ScrollView>
      );
    }
    if (document.nodes.length === 0) {
      return (
        <EmptyState
          title={t('infiniteCanvas.ui.noCardsOnThisBoardYet', 'No cards on this board yet')}
          description={t(
            'infiniteCanvas.ui.addANoteHereAddArtifactsFromTheWebBoardOrAskPoToLayOutAPageMap',
            'Add a note here, add artifacts from the web board, or ask Po to lay out a page map.',
          )}
        />
      );
    }
    if (mode === 'sequences' && sequence === undefined) {
      return (
        <EmptyState
          title={t('infiniteCanvas.ui.noSequencesYet', 'No sequences yet')}
          description={t(
            'infiniteCanvas.ui.connectCardsWithASequenceLinkToSeeThemHereAsNumberedSteps',
            'Connect cards with a Sequence link to see them here as numbered steps.',
          )}
        />
      );
    }
    const bar = arrange && !sheetOpen;
    return (
      <View ref={stageRef} collapsable={false} style={styles.stageWrap} onLayout={onStage} {...responder.panHandlers}>
        <CanvasSpatialStage
          document={shown}
          previews={previews}
          nodeTypes={props.nodeTypes}
          sessionId={props.sessionId}
          {...(mediaUri ? { mediaUri } : {})}
          viewport={viewport}
          {...(selectedId === undefined ? {} : { selectedId })}
          onSelect={(id) => {
            if (id !== undefined && id !== selected?.id && !reduceMotion) selectionTick();
            onSelect(id);
          }}
          {...(sequenceMode && sequence
            ? {
                highlight: new Set(sequence.steps.map((entry) => entry.nodeId)),
                steps: Object.fromEntries(sequence.steps.map((entry, index) => [entry.nodeId, index + 1])),
              }
            : {})}
          onEdgePress={(id) => openBoardSheet({ kind: 'edge', id })}
          onThreadPress={openThread}
          // A sheet covers the lower board, so the zoom buttons step aside; pinch still zooms.
          {...(sheetOpen ? {} : { onZoomIn: () => zoomBy(1.25), onZoomOut: () => zoomBy(0.8), onFit: fitAll })}
          bottomInset={bar ? ARRANGE_BAR : 0}
        />
        {bar ? (
          <View style={styles.arrange}>
            {dragged ? (
              <>
                <Text numberOfLines={1} style={[styles.label, styles.grow]}>
                  {t('infiniteCanvas.ui.moveValue1', 'Move {value1}', {
                    value1: view.nodes[dragged.id]?.title ?? dragged.id,
                  })}
                </Text>
                {NUDGES.map(([direction, Icon]) => (
                  <Button
                    key={direction}
                    variant="outline"
                    style={styles.touch}
                    size="icon-md"
                    accessibilityLabel={nudgeLabel(t, direction)}
                    onPress={() => props.onMove?.(dragged.id, nudge(dragged.position, direction))}
                  >
                    <Icon size={16} />
                  </Button>
                ))}
              </>
            ) : (
              <Text style={[styles.meta, styles.grow]}>
                {t('infiniteCanvas.ui.tapACardThenDragItOrUseTheArrows', 'Tap a card, then drag it or use the arrows.')}
              </Text>
            )}
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View style={styles.screen}>
      <View style={styles.chrome}>
        <View style={styles.titleRow}>
          {editing ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('infiniteCanvas.ui.editBoardTitle', 'Edit board title')}
              onPress={() => openBoardSheet({ kind: 'title' })}
              style={[styles.touch, styles.grow]}
            >
              <Text numberOfLines={1} style={styles.boardTitle}>
                {view.title}
              </Text>
            </Pressable>
          ) : (
            <Text accessibilityRole="header" numberOfLines={1} style={[styles.boardTitle, styles.grow]}>
              {view.title}
            </Text>
          )}
          {props.saving ? (
            <View style={styles.inline} accessibilityLiveRegion="polite">
              <Spinner size="small" />
              <Text style={styles.meta}>{t('infiniteCanvas.ui.saving', 'Saving')}</Text>
            </View>
          ) : (
            <Text style={styles.meta}>{status}</Text>
          )}
        </View>
        <SegmentedControl
          accessibilityLabel={t('infiniteCanvas.ui.boardView', 'Board view')}
          options={[
            ...MODES,
            {
              value: 'threads',
              label: live.length
                ? t('infiniteCanvas.ui.threadsCount', 'Threads ({count})', { count: live.length })
                : t('infiniteCanvas.ui.threads', 'Threads'),
            },
          ]}
          value={mode}
          onValueChange={(value) => isMode(value) && changeMode(value)}
          style={styles.segment}
        />
        {mode === 'threads' ? null : (
          <View style={styles.bar}>
            <Tool
              label={t('infiniteCanvas.ui.arrange', 'Arrange')}
              Icon={PointerIcon}
              selected={arrange}
              disabled={!editable || props.onMove === undefined}
              onPress={toggleArrange}
            />
            <Tool
              label={t('infiniteCanvas.ui.comment', 'Comment')}
              Icon={MessageIcon}
              disabled={!editing}
              onPress={() => startDraft({ kind: 'point', ...centrePoint() })}
            />
            {editable && props.onAddCard ? (
              <Tool
                label={t('infiniteCanvas.ui.addCardShort', '+ Add')}
                accessibilityLabel={t('infiniteCanvas.ui.openAddCard', '+ Add card')}
                Icon={PlusIcon}
                onPress={() => openBoardSheet({ kind: 'add' })}
              />
            ) : null}
            <Tool
              label={t('infiniteCanvas.ui.addNoteShort', '+ Note')}
              accessibilityLabel={t('infiniteCanvas.ui.addANote', 'Add a note')}
              Icon={NoteIcon}
              disabled={!editable || props.onAddNote === undefined}
              onPress={addNote}
            />
            <Tool
              label={t('infiniteCanvas.ui.undo', 'Undo')}
              Icon={UndoIcon}
              disabled={!editable || !props.canUndo}
              onPress={() => props.onUndo?.()}
            />
            <Tool
              label={t('infiniteCanvas.ui.more', 'More')}
              Icon={KebabIcon}
              onPress={() => openBoardSheet({ kind: 'more' })}
            />
            {props.openConversation ? (
              <Tool
                label={t('infiniteCanvas.ui.chat', 'Chat')}
                accessibilityLabel={t('infiniteCanvas.ui.openTheConversation', 'Open the conversation')}
                Icon={SparklesIcon}
                onPress={props.openConversation}
              />
            ) : null}
          </View>
        )}
        {props.conflict || props.stopped ? <CanvasRecovery {...props} /> : null}
        {props.error ? (
          <View style={styles.failure} accessibilityRole="alert">
            <Text style={styles.failureText}>{props.error}</Text>
          </View>
        ) : null}
        {sequenceMode && sequence && current ? (
          <View style={styles.stepper}>
            <Button
              variant="ghost"
              style={styles.touch}
              size="icon-md"
              accessibilityLabel={t('infiniteCanvas.ui.previousStep', 'Previous step')}
              disabled={step <= 0}
              onPress={() => goStep(step - 1)}
            >
              <StepBackIcon size={16} />
            </Button>
            <View style={styles.grow}>
              <Text numberOfLines={1} style={styles.label}>
                {t('infiniteCanvas.ui.sequenceValue1Value2', 'Sequence {value1}: {value2}', {
                  value1: sequence.number,
                  value2: sequence.summary,
                })}
              </Text>
              <Text numberOfLines={1} style={styles.meta} accessibilityLiveRegion="polite">
                {t('infiniteCanvas.ui.stepValue1OfValue2Value3', 'Step {value1} of {value2}: {value3}', {
                  value1: current.position + 1,
                  value2: sequence.steps.length,
                  value3: sequence.steps[current.position]?.title ?? '',
                })}
              </Text>
            </View>
            <Button
              variant="ghost"
              style={styles.touch}
              size="icon-md"
              accessibilityLabel={t('infiniteCanvas.ui.nextStep', 'Next step')}
              disabled={step >= flatSteps.length - 1}
              onPress={() => goStep(step + 1)}
            >
              <StepForwardIcon size={16} />
            </Button>
          </View>
        ) : null}
      </View>

      {body()}

      {sheetOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            threadAnchor
              ? t('infiniteCanvas.ui.closeThread', 'Close thread')
              : t('infiniteCanvas.ui.closeDetails', 'Close details')
          }
          onPress={closeSheet}
          style={styles.scrim}
        />
      ) : null}
      <Sheet open={sheetOpen} onOpenChange={(open) => !open && closeSheet()}>
        <SheetContent backdrop={false} snapPoints={['88%']}>
          {threadAnchor !== undefined && threadKey !== undefined ? (
            <ThreadSheetBody
              key={threadKey}
              {...(openComment ? { comment: openComment } : {})}
              title={commentTitle(document, threadAnchor, t)}
              {...(locked ? { locked } : {})}
              sending={asking !== undefined && asking === threadKey}
              {...(threadError?.id === threadKey ? { error: threadError.message } : {})}
              body={bodies[threadKey] ?? ''}
              onBody={(text) => setBodies((entries) => ({ ...entries, [threadKey]: text }))}
              actions={actionsFor(openComment)}
            />
          ) : nodeSheet && selected ? (
            <NodeSheetBody
              key={selected.id}
              view={view}
              node={selected}
              summary={summaries[selected.id] ?? {}}
              props={props}
              locked={locked}
              threads={{
                comments: byNode.get(selected.id) ?? [],
                titleOf,
                onPick: openThread,
                ...(editing ? { onAdd: () => startDraft({ kind: 'node', nodeId: selected.id }) } : {}),
              }}
            />
          ) : sheet?.kind === 'add' && editable ? (
            <AddCardSheetBody
              sessionId={props.sessionId}
              searchFiles={props.searchFiles}
              onCancel={closeSheet}
              onAdd={(input) => {
                const id =
                  input.type === 'note' ? props.onAddNote?.(centrePoint()) : props.onAddCard?.(input, centrePoint());
                if (!id) return;
                setSheet(undefined);
                setArrange(false);
                onSelect(id);
              }}
            />
          ) : sheet?.kind === 'title' && editing ? (
            <TitleSheetBody
              title={view.title}
              onCancel={closeSheet}
              onSave={(title) => {
                props.onEdit?.((doc) => ({ ...doc, title }));
                closeSheet();
              }}
            />
          ) : sheet?.kind === 'edge' ? (
            <EdgeSheetBody
              key={sheet.id}
              document={document}
              view={view}
              edgeId={sheet.id}
              editable={editable}
              {...(props.onUpdateEdge ? { onUpdate: props.onUpdateEdge } : {})}
              {...(props.onRemoveEdge ? { onRemove: props.onRemoveEdge } : {})}
              onClose={() => setSheet(undefined)}
            />
          ) : sheet?.kind === 'cards' ? (
            <>
              <SheetHeader closeLabel={t('infiniteCanvas.ui.closeCards', 'Close cards')}>
                <SheetTitle>{t('infiniteCanvas.ui.cards', 'Cards')}</SheetTitle>
              </SheetHeader>
              <SheetBody>
                <SheetDescription>
                  {t('infiniteCanvas.ui.tapACardToJumpToIt', 'Tap a card to jump to it')}
                </SheetDescription>
                {document.nodes.map((node) => (
                  <Pressable
                    key={node.id}
                    accessibilityRole="button"
                    accessibilityLabel={t('infiniteCanvas.ui.jumpToValue1', 'Jump to {value1}', {
                      value1: view.nodes[node.id]?.title ?? node.id,
                    })}
                    onPress={() => {
                      setMoved(centreOn(viewport, centreOf(node), stage));
                      setSheet(undefined);
                    }}
                    style={styles.cardRow}
                  >
                    <Text numberOfLines={1} style={[styles.relationLabel, styles.grow]}>
                      {view.nodes[node.id]?.title ?? node.id}
                    </Text>
                    {/* Badge sets alignSelf flex-start; the wrapper lets the row centre it. */}
                    <View>
                      <Badge tone={TYPE_TONE[node.type] ?? 'neutral'} size="xs">
                        {node.type}
                      </Badge>
                    </View>
                  </Pressable>
                ))}
              </SheetBody>
            </>
          ) : sheet?.kind === 'more' ? (
            <>
              <SheetHeader closeLabel={t('infiniteCanvas.ui.closeMore', 'Close more')}>
                <SheetTitle>{t('infiniteCanvas.ui.more', 'More')}</SheetTitle>
              </SheetHeader>
              <SheetBody style={styles.sheetBody}>
                <Button
                  variant="outline"
                  style={styles.touch}
                  disabled={!editable || !props.canRedo}
                  onPress={() => {
                    props.onRedo?.();
                    setSheet(undefined);
                  }}
                >
                  {t('infiniteCanvas.ui.redo', 'Redo')}
                </Button>
                <Button variant="outline" style={styles.touch} onPress={() => setSheet({ kind: 'cards' })}>
                  {t('infiniteCanvas.ui.cards', 'Cards')}
                </Button>
                <Button
                  variant="outline"
                  style={styles.touch}
                  onPress={() => {
                    fitAll();
                    setSheet(undefined);
                  }}
                >
                  {t('infiniteCanvas.ui.fitBoard', 'Fit board')}
                </Button>
              </SheetBody>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </View>
  );
}

function nudgeLabel(t: ReturnType<typeof useT>, direction: CanvasNudge): string {
  if (direction === 'left') return t('infiniteCanvas.ui.moveLeft', 'Move left');
  if (direction === 'right') return t('infiniteCanvas.ui.moveRight', 'Move right');
  if (direction === 'up') return t('infiniteCanvas.ui.moveUp', 'Move up');
  return t('infiniteCanvas.ui.moveDown', 'Move down');
}

/** Edits wait this long for the next one before a save, so a burst of taps writes once. */
const SAVE_DELAY_MS = 600;
const CONFLICT_STATUS = 409;
const MISSING_STATUS = 404;
/** A failed save retries this many times, waiting twice as long each time up to the cap, before it stops. */
const SAVE_RETRIES = 6;
const SAVE_RETRY_BASE_MS = 1000;
const SAVE_RETRY_CAP_MS = 30_000;

const statusOf = (reason: unknown) => (reason instanceof CanvasNativeApiError ? reason.status : undefined);

/** A dropped connection, a timeout, throttling, or a server fault may pass; any other refusal will not change. */
function retryable(status: number | undefined): boolean {
  return status === undefined || status === 0 || status === 408 || status === 429 || status >= 500;
}

export interface CanvasBoardProps extends WebPluginSlotProps {
  source: { path: string };
  /** A fake API for tests; the session's live API otherwise. */
  canvasApi?: CanvasNativeApi;
  saveDelayMs?: number;
}

const mediaKey = (media: CanvasMediaRef) => `${media.scope}:${media.path}`;

export function CanvasBoard(props: CanvasBoardProps) {
  // Native multi-host slots supply the qualified session id used by the API and channels.
  const path = bareWorkspacePath(props.source.path);
  const boardKey = canvasBoardLocalKey(props.sessionId, path);
  return <CanvasBoardSession key={boardKey} {...props} path={path} boardKey={boardKey} />;
}

function CanvasBoardSession({ path, boardKey, ...props }: CanvasBoardProps & { path: string; boardKey: string }) {
  const t = useT();
  const { sessionId, saveDelayMs = SAVE_DELAY_MS } = props;
  const isTemporaryBoard = path.startsWith(CANVAS_TEMPORARY_PREFIX);
  const canvasApi = useMemo(
    () => props.canvasApi ?? (sessionId === null ? undefined : nativeCanvasApi(sessionId)),
    [props.canvasApi, sessionId],
  );
  const get = useCallback(() => getCanvasBoardLocal(boardKey), [boardKey]);
  const subscribe = useCallback((listener: () => void) => {
    const subscription = canvasBoardLocal.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const entry = useSyncExternalStore(subscribe, get, get);
  const update = useCallback(
    (apply: Parameters<typeof updateCanvasBoardLocal>[1]) => updateCanvasBoardLocal(boardKey, apply),
    [boardKey],
  );
  const [loadError, setLoadError] = useState<string>();
  const [openError, setOpenError] = useState<string>();
  const [previews, setPreviews] = useState<Record<string, CanvasNodePreview>>({});
  const [media, setMedia] = useState<Record<string, string>>({});
  const [selectedId, setSelectedId] = useState<string>();
  const loadRequest = useRef<AbortController | undefined>(undefined);
  const readBoard = useCallback(
    async (signal: AbortSignal) => {
      if (!canvasApi) throw new Error('No canvas API.');
      const board = await canvasApi.read(path, signal);
      return {
        ...board,
        document: validateCanvasDocument(board.document),
        writable: board.writable && !isTemporaryBoard,
      };
    },
    [canvasApi, isTemporaryBoard, path],
  );

  const load = useCallback(async () => {
    const start = get();
    if (!canvasApi || start.dirty || start.conflict || start.inFlightSave || start.pendingReloadId) return;
    loadRequest.current?.abort();
    const controller = new AbortController();
    loadRequest.current = controller;
    const { signal } = controller;
    const replace = (board: Parameters<typeof replaceCanvasBoardLocal>[1]) => {
      if (signal.aborted) return;
      update((current) => {
        if (current.generation !== start.generation || current.pendingReloadId) return current;
        if (current.draftDocument && current.baseSha256 === board.sha256)
          return current.writable === board.writable ? current : { ...current, writable: board.writable };
        return replaceCanvasBoardLocal(current, board);
      });
      setLoadError(undefined);
    };
    try {
      replace(await readBoard(signal));
    } catch (reason) {
      if (signal.aborted) return;
      if (statusOf(reason) === MISSING_STATUS && !isTemporaryBoard) {
        replace({ document: emptyBoard(path), writable: true });
      } else {
        setLoadError(
          isTemporaryBoard
            ? canvasTemporaryFailureReason(statusOf(reason), t)
            : canvasFailureReason(statusOf(reason), t),
        );
      }
    }
  }, [canvasApi, get, isTemporaryBoard, path, readBoard, t, update]);

  useEffect(() => {
    void load();
    return () => loadRequest.current?.abort();
  }, [load]);

  useEffect(() => {
    if (!canvasApi) return;
    const nodes = new Map(
      get()
        .draftDocument?.nodes.filter((node) => node.ref)
        .map((node) => [node.id, node]),
    );
    const ids = [...nodes.keys()];
    const controller = new AbortController();
    const { signal } = controller;
    setPreviews({});
    setMedia({});
    void nativePreviewsInBatches(canvasApi, path, ids, signal, {
      onBatch: (batch) => {
        if (signal.aborted) return;
        setPreviews((current) => ({ ...current, ...batch }));
        for (const [nodeId, preview] of Object.entries(batch)) {
          const node = nodes.get(nodeId);
          const media = node && nativePreviewSummary(node, preview).media;
          if (media?.kind !== 'image') continue;
          const key = mediaKey(media);
          void canvasApi
            .media({ scope: media.scope, path: media.path }, signal)
            .then((uri) => {
              if (!signal.aborted) setMedia((current) => ({ ...current, [key]: uri }));
            })
            .catch((reason: unknown) => {
              if (signal.aborted) return false;
              if (preview.kind === 'image' && media.scope === 'temporary') {
                setPreviews((current) => ({
                  ...current,
                  [nodeId]: { kind: 'unavailable', reason: canvasTemporaryFailureReason(statusOf(reason), t) },
                }));
              }
              return false;
            });
        }
      },
    }).catch(() => false); // Preview batch failures fall back to card metadata until the board refreshes.
    return () => controller.abort();
  }, [canvasApi, path, get, entry.revisionLineage, t]);

  const save = useCallback(
    function save(): Promise<boolean> {
      const start = get();
      if (start.inFlightSave) return start.inFlightSave;
      const document = start.draftDocument;
      if (!canvasApi || !document || !start.writable || start.conflict || start.stopped || start.pendingReloadId)
        return Promise.resolve(false);
      if (!start.dirty) return Promise.resolve(true);

      // Register the promise before sending the request, including against a synchronously emitting API fake.
      const run: Promise<boolean> = Promise.resolve().then(async () => {
        let saved: { sha256: string } | undefined;
        let failure: string | undefined;
        let status: number | undefined;
        try {
          saved =
            start.baseSha256 === undefined
              ? await canvasApi.create(path, document)
              : await canvasApi.write(path, document, start.baseSha256);
        } catch (reason) {
          status = statusOf(reason);
          failure = t(
            'infiniteCanvas.ui.poCouldNotSaveYourChangesValue1YourEditsAreStillHere',
            'Po could not save your changes. {value1} Your edits are still here.',
            { value1: canvasFailureReason(status, t) },
          );
        }
        let landed = false;
        update((current) => {
          if (current.inFlightSave !== run) return current;
          const released = { ...current, inFlightSave: undefined, saveEchoes: [] };
          if (current.revisionLineage !== start.revisionLineage) return released;
          if (saved) {
            const next = finishCanvasBoardSave(current, start.generation, saved.sha256);
            landed = !next.conflict;
            return { ...next, inFlightSave: undefined, saveEchoes: [] };
          }
          if (status === CONFLICT_STATUS || current.conflict || current.saveEchoes.length)
            return { ...released, dirty: true, conflict: true, saveError: undefined };
          const retries = current.retries + 1;
          return { ...released, retries, stopped: !retryable(status) || retries > SAVE_RETRIES, saveError: failure };
        });
        // Drain a newer draft using the advanced SHA, even if the last view has already closed.
        if (landed && get().dirty) return save();
        return landed;
      });
      update((current) => ({ ...current, inFlightSave: run }));
      return run;
    },
    [canvasApi, get, path, t, update],
  );

  const { conflict, dirty, generation, inFlightSave, pendingReloadId, retries, stopped, revisionLineage } = entry;
  useEffect(() => {
    if (!dirty || conflict || inFlightSave || pendingReloadId || stopped) return;
    const delay = retries ? Math.min(SAVE_RETRY_CAP_MS, SAVE_RETRY_BASE_MS * 2 ** (retries - 1)) : saveDelayMs;
    const timer = setTimeout(() => void save(), delay);
    return () => clearTimeout(timer);
  }, [conflict, dirty, generation, inFlightSave, pendingReloadId, retries, save, saveDelayMs, stopped]);

  const [history, setHistory] = useState<{ past: CanvasBoardSnapshot[]; future: CanvasBoardSnapshot[] }>({
    past: [],
    future: [],
  });
  useEffect(() => {
    setHistory({ past: [], future: [] });
    setSelectedId(undefined);
    setOpenError(undefined);
  }, [revisionLineage]);
  const commit = (next: CanvasBoardDocument) => update((current) => editCanvasBoardLocal(current, next));
  // While Reload is fetching, an edit can supersede the pending discard but still cannot autosave over a conflict.
  const canEdit = (current: typeof entry) =>
    current.writable && (!current.conflict || current.reloadBusy) && (!current.stopped || current.reloadBusy);
  const edit = (change: (document: CanvasBoardDocument) => CanvasBoardDocument) => {
    const state = get();
    const current = state.draftDocument;
    if (!current || !canEdit(state)) return;
    const next = change(current);
    if (next === current) return;
    if (snapshotChanged(current, next)) {
      const before = boardSnapshot(current);
      setHistory((entries) => ({ past: [...entries.past, before].slice(-HISTORY_LIMIT), future: [] }));
    }
    commit(next);
  };
  const travel = (from: 'past' | 'future') => {
    const state = get();
    const current = state.draftDocument;
    const target = history[from].at(-1);
    if (!current || !target || !canEdit(state)) return;
    const other = from === 'past' ? 'future' : 'past';
    setHistory({
      ...history,
      [from]: history[from].slice(0, -1),
      [other]: [...history[other], boardSnapshot(current)].slice(-HISTORY_LIMIT),
    } as typeof history);
    commit(applyBoardHistory(current, target));
  };

  useEffect(() => {
    if (sessionId === null) return;
    let seen = get().lastChange;
    const receive = () => {
      const change = canvasNativeChanges.select(canvasNativeChanges.store.state, sessionId);
      if (change === seen || change === null) return;
      seen = change;
      const current = get();
      update((entry) => ({ ...entry, lastChange: change }));
      if (
        bareWorkspacePath(change.path) !== path ||
        change.sha256 === current.baseSha256 ||
        current.ownShas.has(change.sha256)
      )
        return;
      if (current.inFlightSave) {
        // The server can emit our SHA before the response carrying it arrives.
        update((entry) => ({ ...entry, saveEchoes: [...entry.saveEchoes, change.sha256] }));
      } else if (current.dirty) {
        update((entry) => ({ ...entry, conflict: true, saveError: undefined }));
      } else if (current.draftDocument) {
        void load();
      }
    };
    // Catch the latest change that arrived while Back had the board closed.
    if (get().dirty || get().conflict) receive();
    else {
      seen = canvasNativeChanges.select(canvasNativeChanges.store.state, sessionId);
      update((entry) => ({ ...entry, lastChange: seen }));
    }
    const subscription = canvasNativeChanges.store.subscribe(receive);
    return () => subscription.unsubscribe();
  }, [sessionId, path, load, get, update]);

  const confirmReload = async () => {
    const start = get();
    if (start.pendingReloadId) return;
    const reloadRequestId = Symbol('reload');
    update((current) => ({ ...current, pendingReloadId: reloadRequestId, reloadBusy: true, reloadError: undefined }));
    const apply = (finish: (current: typeof entry) => typeof entry) =>
      update((current) =>
        current.generation === start.generation && current.pendingReloadId === reloadRequestId
          ? finish(current)
          : current,
      );
    try {
      const board = await readBoard(new AbortController().signal);
      apply((current) => replaceCanvasBoardLocal(current, board));
    } catch (reason) {
      const offline = !(reason instanceof CanvasDocumentError) && retryable(statusOf(reason));
      apply((current) => ({
        ...current,
        pendingReloadId: undefined,
        reloadBusy: false,
        reloadError: offline ? 'offline' : 'invalid',
      }));
    }
  };
  const saveCopy = async () => {
    const start = get();
    if (!canvasApi || !start.draftDocument || start.copyBusy) return;
    const document = start.draftDocument;
    update((current) => ({ ...current, copyBusy: true, copyError: false }));
    const apply = (patch: Partial<typeof entry>) =>
      update((current) =>
        current.revisionLineage === start.revisionLineage ? { ...current, ...patch, copyBusy: false } : current,
      );
    try {
      apply({ savedCopyPath: await saveNativeBoardCopy(canvasApi, path, document) });
    } catch {
      apply({ copyError: true });
    }
  };

  const document = entry.draftDocument;
  if (loadError !== undefined && document === undefined) {
    return (
      <View style={styles.screen}>
        <EmptyState
          title={t('infiniteCanvas.ui.thisBoardCouldNotBeOpened', 'This board could not be opened')}
          description={loadError}
        >
          <Button variant="outline" style={styles.touch} onPress={() => void load()}>
            {t('infiniteCanvas.ui.tryAgain', 'Try again')}
          </Button>
        </EmptyState>
      </View>
    );
  }
  if (document === undefined) {
    return (
      <View
        style={[styles.screen, styles.centred]}
        accessibilityLabel={t('infiniteCanvas.ui.openingBoard', 'Opening board')}
      >
        <Spinner />
      </View>
    );
  }
  const reload = t(
    'infiniteCanvas.ui.reloadTheBoardBeforeUpdatingComments',
    'Reload the board before updating comments.',
  );
  /** Save the asked thread now, past the autosave pause, and hand it to Po only once the file holds it. */
  const askPo = async (change: (document: CanvasBoardDocument) => CanvasBoardDocument, threadId: string) => {
    if (get().conflict || get().stopped || !get().writable) throw new Error(reload);
    edit(change);
    // ponytail: on a conflict `edit` refuses, so the stale copy keeps `asked` until Reload replaces it.
    const reopen = () => edit((document) => updateComment(document, threadId, { status: 'open' }));
    if (!(await save())) {
      // The thread was never handed over, so it must not stay marked as waiting on Po.
      reopen();
      throw new Error(
        get().conflict || get().stopped
          ? reload
          : t('infiniteCanvas.ui.poCouldNotSaveThisCommentTryAgain', 'Po could not save this comment. Try again.'),
      );
    }
    const latest = get().draftDocument;
    const message = latest === undefined ? undefined : threadPrompt(latest, threadId, path);
    try {
      if (sessionId === null || message === undefined)
        throw new Error(t('infiniteCanvas.ui.noSessionToSendTo', 'No session to send to.'));
      props.sendSessionFrame(sessionId, { type: 'prompt', message });
    } catch (failure) {
      reopen();
      throw new Error(
        t(
          'infiniteCanvas.ui.savedToTheBoardButPoCouldNotBeReachedTryAskPoAgain',
          'Saved to the board, but Po could not be reached. Try Ask Po again.',
        ),
        { cause: failure },
      );
    }
  };
  const add = (input: CanvasNewNode, at: CanvasBoardPoint) => {
    const state = get();
    const current = state.draftDocument;
    if (!current || !canEdit(state)) return undefined;
    const added = addCanvasNode(current, input, at);
    edit(() => added.document);
    return added.id;
  };
  return (
    <CanvasBoardView
      sessionId={sessionId ?? undefined}
      nodeTypes={props.slotData?.(canvasNodeTypeSlot)?.map((fill) => fill.data)}
      previewHost={props}
      searchFiles={canvasApi?.searchFiles}
      document={document}
      previews={previews}
      mediaUri={(ref) => media[mediaKey(ref)]}
      mode={entry.mode}
      onModeChange={(mode) => update((current) => ({ ...current, mode }))}
      viewport={entry.viewport}
      onViewportChange={(viewport) => update((current) => ({ ...current, viewport }))}
      selectedId={selectedId}
      onSelect={setSelectedId}
      key={entry.revisionLineage}
      writable={entry.writable}
      saving={!conflict && (inFlightSave !== undefined || (dirty && !stopped && !entry.saveError))}
      conflict={conflict}
      stopped={stopped}
      error={openError ?? (conflict ? undefined : entry.saveError)}
      reloadBusy={entry.reloadBusy}
      reloadError={entry.reloadError}
      copyBusy={entry.copyBusy}
      copyError={entry.copyError}
      savedCopyPath={entry.savedCopyPath}
      onReload={() => void confirmReload()}
      onSaveCopy={() => void saveCopy()}
      onOpenCopy={() => {
        if (!entry.savedCopyPath) return;
        const refusal = openInAuthorNative(props, entry.savedCopyPath);
        if (!refusal) return;
        const tab = props.fileTabFor?.(entry.savedCopyPath, sessionId ?? undefined);
        if (tab) props.openTransientTab(tab);
        else setOpenError(refusal);
      }}
      onRetry={() => update((current) => ({ ...current, stopped: false, retries: 0 }))}
      onRelabel={(nodeId, label) => edit((document) => relabelNode(document, nodeId, label))}
      onConnect={(edge) => edit((document) => connectNodes(document, edge))}
      onRemoveEdge={(edgeId) => edit((document) => removeEdge(document, edgeId))}
      onUpdateEdge={(edgeId, change) => edit((document) => updateEdge(document, edgeId, change))}
      onMove={(nodeId, position) =>
        edit((document) => ({
          ...document,
          nodes: document.nodes.map((node) => (node.id === nodeId ? { ...node, position } : node)),
        }))
      }
      onAddNote={(at) => add({ type: 'note', text: NEW_NOTE_TEXT }, at)}
      onAddCard={add}
      onDeleteNode={(nodeId) => edit((document) => removeNodes(document, [nodeId]))}
      onNoteText={(nodeId, text) => edit((document) => setNoteText(document, nodeId, text))}
      onUndo={() => travel('past')}
      onRedo={() => travel('future')}
      canUndo={history.past.length > 0}
      canRedo={history.future.length > 0}
      {...(props.openConversation ? { openConversation: props.openConversation } : {})}
      onEdit={edit}
      onAskPo={askPo}
      onOpen={(nodeId) => {
        const node = document.nodes.find((entry) => entry.id === nodeId);
        const target = node === undefined ? undefined : openablePath(node);
        const refusal =
          target === undefined
            ? t('infiniteCanvas.ui.thisCardHasNoFileToOpen', 'This card has no file to open.')
            : openInAuthorNative(props, target);
        if (refusal !== undefined) setOpenError(refusal);
      }}
    />
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  centred: { alignItems: 'center', justifyContent: 'center' },
  content: { gap: theme.spacing(4), padding: theme.spacing(4), paddingBottom: theme.spacing(10) },
  boardTitle: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeight.xl,
    fontWeight: theme.fontWeight.semibold,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  inline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  grow: { flex: 1 },
  segment: { minHeight: 44 },
  chrome: {
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(4),
    paddingTop: theme.spacing(3),
    paddingBottom: theme.spacing(2),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.bg,
  },
  touch: { minWidth: 44, minHeight: 44, justifyContent: 'center' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  suggestion: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(2),
  },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  bar: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: theme.spacing(1) },
  tool: {
    flex: 1,
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    gap: theme.spacing(0.5),
    borderRadius: theme.borderRadius.md,
  },
  toolSelected: { backgroundColor: theme.colors['tint-green'] },
  toolDisabled: { opacity: 0.4 },
  toolLabel: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
  },
  toolLabelSelected: { color: theme.colors.green, fontWeight: theme.fontWeight.semibold },
  label: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
  },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  stageWrap: { flex: 1 },
  arrange: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    minHeight: 76,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(4),
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2), paddingTop: theme.spacing(2) },
  noteField: { minHeight: 96 },
  cardRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  ask: {
    gap: theme.spacing(2),
    alignItems: 'flex-start',
    padding: theme.spacing(3),
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    borderColor: theme.colors.magenta,
    backgroundColor: theme.colors['tint-magenta'],
  },
  askText: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  failure: {
    padding: theme.spacing(3),
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    borderColor: theme.colors['edge-red'],
    backgroundColor: theme.colors['tint-red'],
  },
  failureText: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  rowPressed: { opacity: 0.85 },
  detail: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  unlink: { width: 44, height: 44 },
  /** The shared field draws its border from a variant the sheet input can drop, so the well is restated here. */
  well: {
    width: '100%',
    minHeight: 44,
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
    paddingHorizontal: theme.spacing(3),
    justifyContent: 'center',
  },
  picker: { justifyContent: 'space-between' },
  wellInput: { flex: 1, minHeight: 42, width: '100%' },
  scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: theme.colors.deep, opacity: 0.6 },
  thumb: { width: 56, height: 56, borderRadius: theme.borderRadius.md, backgroundColor: theme.colors.deep },
  placeholder: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  previewLarge: {
    width: '100%',
    aspectRatio: 16 / 10,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.deep,
  },
  previewText: { padding: theme.spacing(3), aspectRatio: undefined, minHeight: 96 },
  excerptLarge: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
  },
  sheetBody: { gap: theme.spacing(4) },
  sheetMeta: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  path: { minWidth: 0, flexShrink: 1, fontFamily: fontOf(theme.fontFamily.mono) },
  field: { gap: theme.spacing(2) },
  relation: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  relationText: { flex: 1, minHeight: 44, justifyContent: 'center' },
  relationLabel: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
}));
