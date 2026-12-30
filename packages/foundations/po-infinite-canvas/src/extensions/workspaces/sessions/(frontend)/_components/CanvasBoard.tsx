import { PO_REFERENCE_DRAG_TYPE, t, useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  AppWindowIcon,
  Button,
  CheckIcon,
  EmptyState,
  FileIcon,
  FlowGraph,
  type FlowGraphEdge,
  type FlowGraphNode,
  ImageIcon,
  Input,
  Label,
  LoaderIcon,
  MessageIcon,
  NoteIcon,
  PointerIcon,
  RedoIcon,
  RefreshIcon,
  Separator,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  UndoIcon,
  type FlowGraphPlaceTarget,
  type FlowGraphSide,
} from '@agimon-ai/po-web-components';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentType,
  type DragEvent,
  type FormEvent,
  type ReactNode,
} from 'react';

import { CANVAS_ARTIFACT_PREFIX, CANVAS_SPACE_PREFIX } from '../../../../../constants/infiniteCanvas';
import {
  addComment,
  detachComments,
  isCanvasReferencePath,
  isCanvasRelativePath,
  removeComment,
  removeNodes,
  updateComment,
  type CanvasBoardComment,
  type CanvasBoardCommentAnchor,
  type CanvasBoardDocument,
  type CanvasBoardEdgeKind,
  type CanvasBoardNode,
  defaultNodeSize,
} from '../../../../../types/canvasBoard';
import type { CanvasNodeTypeContribution } from '../../../../../types/canvasNodeType';
import { dropReferenceFrom, storyRefFrom, type CanvasPathSuggestion } from '../_lib/canvasAddSuggestions';
import {
  addCanvasNode,
  applyBoardHistory,
  boardCentre,
  boardSnapshot,
  commentPins,
  fitCanvasNodeToMedia,
  NEW_NOTE_TEXT,
  resizeCanvasNodes,
  setNoteText,
  snapshotChanged,
  viewportCentre,
  viewportPoint,
  type CanvasAddableType,
  type CanvasBoardSnapshot,
  type CanvasNewNode,
  type CanvasPoint,
} from '../_lib/canvasBoardEdits';
import { emitCanvasWarning } from '../_lib/canvasLog';
import {
  buildCanvasView,
  commentTitle,
  connectNodes,
  personSays,
  relabelNode,
  updateEdge,
  type CanvasNodePreview,
  type ThreadFilter,
} from '../_lib/canvasView';
import { CanvasNodeCard, TitleEditor } from './CanvasNodeCard';
import { CanvasPathCombobox } from './CanvasPathCombobox';
import { ThreadPin, ThreadsIndex, type ThreadActions } from './CanvasThreads';

/**
 * `conflict` pauses saving behind the rose reload banner; `readonly` hides
 * editing; `error` is a save or load that really failed.
 */
export type CanvasBoardStatus = 'loading' | 'saved' | 'unsaved' | 'saving' | 'conflict' | 'readonly' | 'error';

export interface CanvasBoardProps {
  document: CanvasBoardDocument;
  /** Previews by node id; a missing entry shows the card loading. */
  previews?: Readonly<Record<string, CanvasNodePreview>>;
  /** Resolved image or video URLs by node id. */
  mediaUrls?: Readonly<Record<string, string>>;
  /** Plugin card views from `infinite-canvas.node-type`. */
  nodeTypes?: readonly CanvasNodeTypeContribution[];
  status?: CanvasBoardStatus;
  /** What failed, shown in the red strip beside an `error` status. */
  statusMessage?: string;
  /** A calm one-line note in the header, such as why a card could not open. Not an error, so not red. */
  notice?: string;
  /** Retry after an `error`: saves the pending edits again, or reopens a board that failed to load. */
  onRetry?: () => void;
  height?: number;
  onChange?: (next: CanvasBoardDocument) => void;
  onOpenNode?: (node: CanvasBoardNode) => void;
  onReload?: () => void;
  /** On a conflict: keep the person's edits as a new board beside the original. */
  onSaveCopy?: () => void;
  /** Undo history belongs to one loaded board: a new key, such as on load or reload, clears it. */
  historyKey?: string | number;
  /** Saves now, past the autosave pause. On a saved board it writes again, which also proves the file still holds it. */
  onSave?: () => void;
  onRefresh?: () => void;
  /**
   * Saves the board with the thread marked asked, then hands the thread to Po. Rejects with the words the thread
   * shows when the save or the hand-off fails. Without it, Ask Po only saves through `onChange`.
   */
  onAskPo?: (request: { document: CanvasBoardDocument; threadId: string }) => Promise<void>;
  /** Whether a workspace path exists, so the add form can warn before a card points at nothing. A miss only warns. */
  onCheckPath?: (path: string, signal?: AbortSignal) => Promise<boolean>;
  /** Files the add form suggests for a card type and what the person typed; without it the path is typed in full. */
  onSuggestPaths?: (
    type: Exclude<CanvasAddableType, 'note'>,
    query: string,
    signal: AbortSignal,
  ) => Promise<CanvasPathSuggestion[]>;
  /** The session whose files a dropped Po reference must belong to; without it the board takes no drops. */
  sessionId?: string;
  /** Story and test seeds for the initial selection and an open connect popover. */
  defaultSelectedIds?: string[];
  defaultPendingConnection?: { source: string; target: string };
  /** Story and test seed for an open add form. */
  defaultAdding?: Exclude<CanvasAddableType, 'note'>;
  /** Story and test seed for the drop outline a dragged file draws. */
  defaultDropActive?: boolean;
  /** Story and test seed for what the open add form's path field already holds. */
  defaultAddPath?: string;
  /** Story and test seed for a note whose text is open for editing. */
  defaultEditingNoteId?: string;
  /** Story and test seeds for comment mode, an open or draft thread, and the thread index. */
  defaultComments?: CanvasCommentSeed;
}

export interface CanvasCommentSeed {
  commenting?: boolean;
  openThreadId?: string;
  draft?: { anchor: CanvasBoardCommentAnchor; body?: string };
  indexOpen?: boolean;
  filter?: ThreadFilter;
  showResolved?: boolean;
}

/** The strip above the canvas holding the title and the thread index; fit-to-view never reaches under it. */
const HEADER_HEIGHT = 48;
/** The rose conflict strip under the header, so it never covers the title. */
const BANNER_HEIGHT = 40;
/** Undo steps kept in memory per board. */
const HISTORY_LIMIT = 50;

interface BoardHistory {
  past: CanvasBoardSnapshot[];
  future: CanvasBoardSnapshot[];
}
const EMPTY_HISTORY: BoardHistory = { past: [], future: [] };

/** Typing in a field keeps the browser's own undo. */
const typingTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/u.test(target.tagName));
/** Open-thread key for a comment not saved yet; the colon keeps it apart from every saved thread id. */
const DRAFT = 'draft:new';
const EDGE_KINDS: readonly { kind: CanvasBoardEdgeKind; label: string }[] = [
  {
    kind: 'link',
    get label() {
      return t('infiniteCanvas.ui.link', 'Link');
    },
  },
  {
    kind: 'flow',
    get label() {
      return t('infiniteCanvas.ui.flow', 'Flow');
    },
  },
  {
    kind: 'sequence',
    get label() {
      return t('infiniteCanvas.ui.sequence', 'Sequence');
    },
  },
];

type Tool = 'select' | 'comment' | CanvasAddableType;

const TOOLS: readonly { id: Tool; label: string; icon: ComponentType<{ className?: string }> }[] = [
  {
    id: 'select',
    get label() {
      return t('infiniteCanvas.ui.select', 'Select');
    },
    icon: PointerIcon,
  },
  {
    id: 'comment',
    get label() {
      return t('infiniteCanvas.ui.comment', 'Comment');
    },
    icon: MessageIcon,
  },
  {
    id: 'artifact',
    get label() {
      return t('infiniteCanvas.ui.artifact', 'Artifact');
    },
    icon: FileIcon,
  },
  {
    id: 'story',
    get label() {
      return t('infiniteCanvas.ui.story', 'Story');
    },
    icon: AppWindowIcon,
  },
  {
    id: 'frame',
    get label() {
      return t('infiniteCanvas.ui.frame', 'Frame');
    },
    icon: ImageIcon,
  },
  {
    id: 'note',
    get label() {
      return t('infiniteCanvas.ui.note', 'Note');
    },
    icon: NoteIcon,
  },
];

/** A tinted active tool, so the view's one filled jade button stays free for the action that matters. */
const ACTIVE_TOOL =
  'border border-po-edge-green bg-po-tint-green text-po-green hover:bg-po-tint-green hover:text-po-green';
const ACTIVE_COMMENT =
  'border border-po-edge-magenta bg-po-tint-magenta text-po-magenta hover:bg-po-tint-magenta hover:text-po-magenta';

const toolName = (id: Tool, label: string) =>
  id === 'select' || id === 'comment'
    ? label
    : t('infiniteCanvas.ui.addTool', 'Add {tool}', { tool: label.toLowerCase() });

function ToolRail({
  onAdd,
  onComment,
  onSelect,
  onUndo,
  onRedo,
  disabled,
  active = 'select',
}: {
  onAdd?: (type: CanvasAddableType) => void;
  onComment?: () => void;
  onSelect: () => void;
  onUndo?: () => void;
  onRedo?: () => void;
  disabled: boolean;
  active?: Tool;
}) {
  const t = useT();
  return (
    <TooltipProvider>
      <div
        role="toolbar"
        aria-label={t('infiniteCanvas.ui.boardTools', 'Board tools')}
        aria-orientation="vertical"
        className="flex flex-col gap-1 rounded-lg border border-po-border bg-po-panel p-1 shadow-sm"
      >
        {TOOLS.map(({ id, label, icon: Icon }, index) => (
          <Fragment key={id}>
            {index === 2 ? <Separator className="my-0.5" /> : null}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-md"
                  className={id === active ? (id === 'comment' ? ACTIVE_COMMENT : ACTIVE_TOOL) : undefined}
                  aria-label={toolName(id, label)}
                  aria-pressed={id === 'select' || id === 'comment' ? id === active : undefined}
                  disabled={
                    id !== 'select' && (disabled || (id === 'comment' ? onComment === undefined : onAdd === undefined))
                  }
                  onClick={() => {
                    if (id === 'select') onSelect();
                    else if (id === 'comment') onComment?.();
                    else onAdd?.(id);
                  }}
                >
                  <Icon className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="right">{toolName(id, label)}</TooltipContent>
            </Tooltip>
          </Fragment>
        ))}
        <Separator className="my-0.5" />
        {[
          { key: 'undo', label: t('infiniteCanvas.ui.undo', 'Undo'), icon: UndoIcon, run: onUndo },
          { key: 'redo', label: t('infiniteCanvas.ui.redo', 'Redo'), icon: RedoIcon, run: onRedo },
        ].map(({ key, label, icon: Icon, run }) => (
          <Tooltip key={key}>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon-md" aria-label={label} disabled={run === undefined} onClick={run}>
                <Icon className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right">{label}</TooltipContent>
          </Tooltip>
        ))}
      </div>
    </TooltipProvider>
  );
}

const STATUS_LABELS: Record<CanvasBoardStatus, string> = {
  get loading() {
    return t('infiniteCanvas.ui.loading', 'Loading');
  },
  get saved() {
    return t('infiniteCanvas.ui.saved', 'Saved');
  },
  get unsaved() {
    return t('infiniteCanvas.ui.unsaved', 'Unsaved');
  },
  get saving() {
    return t('infiniteCanvas.ui.saving', 'Saving');
  },
  get conflict() {
    return t('infiniteCanvas.ui.paused', 'Paused');
  },
  get readonly() {
    return t('infiniteCanvas.ui.readOnly', 'Read only');
  },
  get error() {
    return t('infiniteCanvas.ui.notSaved', 'Not saved');
  },
};

/** A local save takes a few milliseconds; the spinner stays this long after it so the person sees it happen. */
export const SAVING_HOLD_MS = 500;

function BoardHeader({
  title,
  status,
  onRefresh,
  onSave,
  onRename,
}: {
  title: string;
  status: CanvasBoardStatus;
  onRefresh?: () => void;
  onSave?: () => void;
  /** Renames the board from a double-click on its title; given only while the board is editable. */
  onRename?: (title: string) => void;
}) {
  const t = useT();
  const [holding, setHolding] = useState(false);
  const [renaming, setRenaming] = useState(false);
  useEffect(() => {
    if (status === 'saving') {
      setHolding(true);
      return;
    }
    const timer = setTimeout(() => setHolding(false), SAVING_HOLD_MS);
    return () => clearTimeout(timer);
  }, [status]);
  // Only a finished save is held back; new edits and failures show at once.
  const shown = holding && status === 'saved' ? 'saving' : status;
  const label = (
    <>
      {shown === 'error' ? <AlertIcon aria-hidden className="size-3.5 text-po-red" /> : null}
      {/* Loading keeps its one spinner on the canvas; saving shows it here. */}
      {shown === 'saving' ? <LoaderIcon aria-hidden className="size-3 animate-spin" /> : null}
      {shown === 'saved' ? <CheckIcon aria-hidden className="size-3 text-po-green" /> : null}
      {STATUS_LABELS[shown]}
    </>
  );
  const savable = onSave !== undefined && (shown === 'saved' || shown === 'unsaved' || shown === 'saving');
  return (
    <div className="flex h-8 min-w-0 max-w-sm items-center gap-2 rounded-lg border border-po-border bg-po-panel pl-3 pr-1 shadow-sm">
      {renaming && onRename ? (
        <TitleEditor
          text={title}
          label={t('infiniteCanvas.ui.boardTitle', 'Board title')}
          edit={{
            save: (next) => {
              setRenaming(false);
              if (next.trim() !== title) onRename(next);
            },
            cancel: () => setRenaming(false),
          }}
        />
      ) : (
        <span
          className="min-w-0 truncate text-base font-semibold text-po-hi"
          onDoubleClick={onRename ? () => setRenaming(true) : undefined}
        >
          {title}
        </span>
      )}
      <span
        className={`flex shrink-0 items-center gap-1 text-sm ${shown === 'error' ? 'font-semibold text-po-hi' : 'text-po-dim'}`}
        role="status"
      >
        {savable ? (
          <Button
            variant="ghost"
            size="xs"
            // Saving refuses clicks but stays at full strength, so its spinner reads.
            className="gap-1 disabled:opacity-100"
            title={t('infiniteCanvas.ui.saveNow', 'Save now')}
            disabled={shown === 'saving'}
            onClick={onSave}
          >
            {label}
          </Button>
        ) : (
          label
        )}
      </span>
      {onRefresh ? (
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('infiniteCanvas.ui.refreshBoard', 'Refresh board')}
          title={t('infiniteCanvas.ui.refresh', 'Refresh')}
          disabled={status === 'loading'}
          onClick={onRefresh}
        >
          <RefreshIcon className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}

/** The person's board changed elsewhere: a rose strip under the header, clear of the title, with one way forward. */
function ConflictBanner({ onReload, onSaveCopy }: { onReload?: () => void; onSaveCopy?: () => void }) {
  const t = useT();
  return (
    <div
      role="alert"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-po-edge-magenta bg-po-tint-magenta px-3"
      style={{ height: BANNER_HEIGHT }}
    >
      <span className="min-w-0 truncate text-base text-po-hi">
        {t(
          'infiniteCanvas.ui.thisBoardChangedElsewherePoPausedSavingSoNothingIsOverwritten',
          'This board changed elsewhere. Po paused saving so nothing is overwritten.',
        )}
      </span>
      <span className="flex shrink-0 gap-1.5">
        {onSaveCopy ? (
          <Button variant="ghost" size="sm" onClick={onSaveCopy}>
            {t('infiniteCanvas.ui.saveMyCopy', 'Save my copy')}
          </Button>
        ) : null}
        <Button variant="secondary" size="sm" onClick={onReload} disabled={onReload === undefined}>
          {t('infiniteCanvas.ui.reloadBoard', 'Reload board')}
        </Button>
      </span>
    </div>
  );
}

/** A real failure, so red: what failed in words, and one way to try again. Pending edits stay on the board. */
function SaveErrorBanner({ message, onRetry }: { message?: string; onRetry?: () => void }) {
  const t = useT();
  const text =
    message ?? t('infiniteCanvas.ui.saveFailure', 'Po could not save your changes. Your edits are still here.');
  return (
    <div
      role="alert"
      className="ml-4 flex min-w-0 items-center gap-2 rounded-lg border border-po-red bg-po-tint-red py-1.5 pl-3 pr-1.5 shadow-sm"
    >
      <AlertIcon className="size-4 shrink-0 text-po-red" aria-hidden />
      <span className="min-w-0 truncate text-base text-po-hi" title={text}>
        {text}
      </span>
      <Button
        variant="outline"
        size="sm"
        className="border-po-red bg-po-panel text-po-hi hover:border-po-red hover:text-po-hi"
        onClick={onRetry}
        disabled={onRetry === undefined}
      >
        {t('infiniteCanvas.ui.tryAgain', 'Try again')}
      </Button>
    </div>
  );
}

/** While the file is read: a quiet line where the empty state would otherwise sit. */
function BoardLoading() {
  const t = useT();
  return (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
      <span className="flex items-center gap-2 rounded-lg border border-po-border bg-po-panel px-4 py-2.5 text-base text-po-dim shadow-sm">
        <LoaderIcon className="size-4 animate-spin" />
        {t('infiniteCanvas.ui.openingBoard', 'Opening board')}
      </span>
    </div>
  );
}

function ConnectPopover({
  sourceTitle,
  targetTitle,
  initial,
  onCancel,
  onConnect,
}: {
  sourceTitle: string;
  targetTitle: string;
  /** An existing connector being edited: its label and kind fill the form, and the button saves. */
  initial?: { label: string; kind: CanvasBoardEdgeKind };
  onCancel: () => void;
  onConnect: (label: string, kind: CanvasBoardEdgeKind) => void;
}) {
  const t = useT();
  const [label, setLabel] = useState(initial?.label ?? '');
  const [kind, setKind] = useState<CanvasBoardEdgeKind>(initial?.kind ?? 'link');
  return (
    <form
      aria-label={
        initial
          ? t('infiniteCanvas.ui.editConnection', 'Edit connection')
          : t('infiniteCanvas.ui.newConnection', 'New connection')
      }
      className="absolute left-1/2 top-4 z-20 flex w-80 -translate-x-1/2 flex-col gap-2.5 rounded-lg border border-po-border bg-po-panel p-3 shadow-2xl"
      onSubmit={(event) => {
        event.preventDefault();
        onConnect(label, kind);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      <span className="truncate text-base text-po-hi">
        {sourceTitle} <span className="text-po-dim">{t('infiniteCanvas.ui.to', 'to')}</span> {targetTitle}
      </span>
      <Input
        autoFocus
        size="sm"
        aria-label={t('infiniteCanvas.ui.connectionLabel', 'Connection label')}
        placeholder={t('infiniteCanvas.ui.labelSuchAsProceed', 'Label, such as Proceed')}
        maxLength={200}
        value={label}
        onChange={(event) => setLabel(event.target.value)}
      />
      <div
        role="radiogroup"
        aria-label={t('infiniteCanvas.ui.connectionKind', 'Connection kind')}
        className="flex gap-1 rounded-md bg-po-deep p-0.5"
      >
        {EDGE_KINDS.map((option) => (
          <Button
            key={option.kind}
            type="button"
            role="radio"
            aria-checked={kind === option.kind}
            variant={kind === option.kind ? 'subtle' : 'ghost'}
            size="xs"
            className={kind === option.kind ? 'flex-1 text-po-hi shadow-sm' : 'flex-1'}
            onClick={() => setKind(option.kind)}
          >
            {option.label}
          </Button>
        ))}
      </div>
      <div className="flex justify-end gap-1.5">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t('infiniteCanvas.ui.cancel', 'Cancel')}
        </Button>
        <Button type="submit" variant="primary" size="sm">
          {initial ? t('infiniteCanvas.ui.save', 'Save') : t('infiniteCanvas.ui.connect', 'Connect')}
        </Button>
      </div>
    </form>
  );
}

function BoardEmptyState({ onAdd, dropHint }: { onAdd?: (type: CanvasAddableType) => void; dropHint?: boolean }) {
  const t = useT();
  const disabled = onAdd === undefined;
  return (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
      <EmptyState
        className="pointer-events-auto mx-4 w-auto max-w-[520px] flex-none rounded-lg border border-po-border bg-po-panel px-6 py-5 shadow-sm"
        title={t('infiniteCanvas.ui.startYourBoard', 'Start your board')}
        description={t(
          'infiniteCanvas.ui.bringInArtifactsUIStoriesOrVideoFramesThenConnectThemToMapAPageFlowOrAStoryboard',
          'Bring in artifacts, UI stories, or video frames, then connect them to map a page flow or a storyboard.',
        )}
      >
        <div className="flex flex-wrap justify-center gap-1.5">
          <Button variant="primary" size="sm" disabled={disabled} onClick={() => onAdd?.('artifact')}>
            <FileIcon className="size-3.5" />
            {t('infiniteCanvas.ui.addArtifact', 'Add artifact')}
          </Button>
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onAdd?.('story')}>
            <AppWindowIcon className="size-3.5" />
            {t('infiniteCanvas.ui.story', 'Story')}
          </Button>
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onAdd?.('frame')}>
            <ImageIcon className="size-3.5" />
            {t('infiniteCanvas.ui.frame', 'Frame')}
          </Button>
          <Button variant="outline" size="sm" disabled={disabled} onClick={() => onAdd?.('note')}>
            <NoteIcon className="size-3.5" />
            {t('infiniteCanvas.ui.note', 'Note')}
          </Button>
        </div>
        {dropHint ? (
          <p className="text-sm text-po-dim">
            {t(
              'infiniteCanvas.ui.orDragAFileFromArtifactsOntoTheBoard',
              'Or drag a file from Artifacts onto the board.',
            )}
          </p>
        ) : null}
      </EmptyState>
    </div>
  );
}

const ADD_TITLES: Record<Exclude<CanvasAddableType, 'note'>, string> = {
  get artifact() {
    return t('infiniteCanvas.ui.addArtifact', 'Add artifact');
  },
  get story() {
    return t('infiniteCanvas.ui.addStory', 'Add story');
  },
  get frame() {
    return t('infiniteCanvas.ui.addFrame', 'Add frame');
  },
};

/** Examples only; each field keeps a visible label. The server checks the reference when it saves. */
const PATH_EXAMPLES: Record<'artifact' | 'frame', string> = {
  artifact: 'docs/home.md or artifact:screens/home.png',
  frame: 'artifact:frames/launch-1.png or artifact:clips/launch.mp4',
};

/** The ring every focusable control in po-web-components draws, at full strength on fields. */
const FIELD_FOCUS = 'focus-visible:ring-2 focus-visible:ring-po-green';

function FormField({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className="text-sm">
        {label}
      </Label>
      {children(id)}
    </div>
  );
}

/** Asks for the file a new card references, inline over the canvas like the connect popover. */
function AddNodeForm({
  type,
  onCancel,
  onAdd,
  onCheckPath,
  onSuggest,
  initialPath = '',
}: {
  type: Exclude<CanvasAddableType, 'note'>;
  onCancel: () => void;
  onAdd: (node: CanvasNewNode) => void;
  onCheckPath?: (path: string, signal?: AbortSignal) => Promise<boolean>;
  onSuggest?: CanvasBoardProps['onSuggestPaths'];
  initialPath?: string;
}) {
  const t = useT();
  const [path, setPath] = useState(initialPath);
  const [label, setLabel] = useState('');
  const [time, setTime] = useState('');
  const [projectPath, setProjectPath] = useState('');
  const [storyExport, setStoryExport] = useState('');
  // A path picked from the suggestions came from the search, so Add does not search for it again.
  const [picked, setPicked] = useState<string>();
  const suggestForType = useCallback(
    (query: string, signal: AbortSignal) => onSuggest!(type, query, signal),
    [onSuggest, type],
  );
  const suggest = onSuggest ? suggestForType : undefined;
  const [checking, setChecking] = useState(false);
  // The path the host search did not list; editing the path clears the warning.
  const [missing, setMissing] = useState<string>();
  const check = useRef<AbortController>(undefined);
  useEffect(() => () => check.current?.abort(), []);
  const seconds = time.trim() === '' ? undefined : Number(time);
  const timeValid = seconds === undefined || (Number.isFinite(seconds) && seconds >= 0);
  const trimmed = path.trim();
  const pathValid =
    trimmed === '' || (type === 'story' ? isCanvasRelativePath(trimmed) : isCanvasReferencePath(trimmed));
  const projectValid = projectPath.trim() === '' || isCanvasRelativePath(projectPath.trim());
  const warned = missing !== undefined && missing === trimmed;
  const ready =
    trimmed !== '' &&
    pathValid &&
    projectValid &&
    timeValid &&
    !checking &&
    (type !== 'story' || projectPath.trim() !== '');
  const add = () => {
    const ref =
      type === 'story'
        ? {
            projectPath: projectPath.trim(),
            storyPath: trimmed,
            ...(storyExport.trim() ? { storyExport: storyExport.trim() } : {}),
          }
        : { path: trimmed, ...(type === 'frame' && seconds !== undefined ? { timeSeconds: seconds } : {}) };
    onAdd({ type, ...(label.trim() ? { label } : {}), ref });
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    // Artifact and space files, story files, and a path already warned about skip the workspace search.
    const searchable =
      type !== 'story' &&
      !warned &&
      trimmed !== picked &&
      onCheckPath !== undefined &&
      !trimmed.startsWith(CANVAS_ARTIFACT_PREFIX) &&
      !trimmed.startsWith(CANVAS_SPACE_PREFIX);
    if (!searchable) return add();
    const controller = new AbortController();
    check.current = controller;
    setChecking(true);
    let found = true;
    try {
      found = await onCheckPath(trimmed, controller.signal);
    } catch (error) {
      // A failed search must not block the card; the server still checks the reference on save.
      emitCanvasWarning('[infinite-canvas] path check failed', error);
    }
    if (controller.signal.aborted) return;
    setChecking(false);
    if (found) add();
    else setMissing(trimmed);
  };
  return (
    <form
      aria-label={ADD_TITLES[type]}
      className="absolute left-1/2 top-4 z-20 flex w-96 -translate-x-1/2 flex-col gap-2.5 rounded-lg border border-po-border bg-po-panel p-3 shadow-2xl"
      onSubmit={(event) => void submit(event)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      <span className="text-base font-semibold text-po-hi">{ADD_TITLES[type]}</span>
      {type === 'story' ? (
        <FormField label={t('infiniteCanvas.ui.project', 'Project')}>
          {(id) => (
            <Input
              id={id}
              autoFocus
              size="sm"
              className={FIELD_FOCUS}
              // no-untranslated-jsx: ignore - Technical path or story export example, not UI copy.
              placeholder="packages/clients/po-web"
              value={projectPath}
              aria-invalid={!projectValid || undefined}
              onChange={(event) => setProjectPath(event.target.value)}
            />
          )}
        </FormField>
      ) : null}
      <FormField
        label={type === 'story' ? t('infiniteCanvas.ui.storyFile', 'Story file') : t('infiniteCanvas.ui.path', 'Path')}
      >
        {(id) => (
          <CanvasPathCombobox
            id={id}
            autoFocus={type !== 'story'}
            className={FIELD_FOCUS}
            placeholder={
              suggest && type !== 'story'
                ? t('infiniteCanvas.ui.searchFilesOrPasteAPath', 'Search files or paste a path')
                : type === 'story'
                  ? // no-untranslated-jsx: ignore - Technical story path example, not UI copy.
                    'src/Checkout.stories.tsx'
                  : PATH_EXAMPLES[type]
            }
            value={path}
            invalid={!pathValid}
            suggest={suggest}
            onChange={setPath}
            onPick={(chosen) => {
              if (type === 'story') {
                const story = storyRefFrom(chosen);
                if (story.projectPath) setProjectPath(story.projectPath);
                setPath(story.storyPath);
                setPicked(story.storyPath);
              } else setPicked(chosen);
            }}
          />
        )}
      </FormField>
      {!pathValid ? (
        <span role="alert" className="text-sm text-po-red">
          {type === 'story'
            ? t('infiniteCanvas.ui.useARelativePathInsideTheProject', 'Use a relative path inside the project.')
            : t(
                'infiniteCanvas.ui.useAWorkspacePathArtifactOrSpace',
                'Use a workspace path, artifact:<path>, or @space:<id>/<path>.',
              )}
        </span>
      ) : null}
      {warned ? (
        <span role="status" className="text-sm text-po-yellow">
          {t(
            'infiniteCanvas.ui.poCouldNotFindThisFile',
            'Po could not find this file in the workspace. Check the path, or add the card anyway.',
          )}
        </span>
      ) : null}
      {type === 'story' ? (
        <FormField label={t('infiniteCanvas.ui.export', 'Export')}>
          {(id) => (
            <Input
              id={id}
              size="sm"
              className={FIELD_FOCUS}
              placeholder={t('infiniteCanvas.ui.default', 'Default')}
              value={storyExport}
              onChange={(event) => setStoryExport(event.target.value)}
            />
          )}
        </FormField>
      ) : null}
      {type === 'frame' ? (
        <FormField label={t('infiniteCanvas.ui.timeInSeconds', 'Time in seconds')}>
          {(id) => (
            <Input
              id={id}
              size="sm"
              inputMode="decimal"
              className={FIELD_FOCUS}
              aria-invalid={!timeValid || undefined}
              placeholder="2.5"
              value={time}
              onChange={(event) => setTime(event.target.value)}
            />
          )}
        </FormField>
      ) : null}
      <FormField label={t('infiniteCanvas.ui.titleOptional', 'Title (optional)')}>
        {(id) => (
          <Input
            id={id}
            size="sm"
            className={FIELD_FOCUS}
            placeholder={t('infiniteCanvas.ui.checkout', 'Checkout')}
            maxLength={200}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
          />
        )}
      </FormField>
      <div className="flex justify-end gap-1.5">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t('infiniteCanvas.ui.cancel', 'Cancel')}
        </Button>
        <Button type="submit" variant="primary" size="sm" disabled={!ready}>
          {warned ? t('infiniteCanvas.ui.addAnyway', 'Add anyway') : t('infiniteCanvas.ui.add', 'Add')}
        </Button>
      </div>
    </form>
  );
}

function nodeTypeFor(
  node: CanvasBoardNode,
  preview: CanvasNodePreview | undefined,
  nodeTypes: readonly CanvasNodeTypeContribution[],
): CanvasNodeTypeContribution | undefined {
  const customType = preview?.kind === 'custom' ? preview.type : undefined;
  return nodeTypes.find((entry) => entry.type === node.type || entry.type === customType);
}

function anchorFor(target: FlowGraphPlaceTarget): CanvasBoardCommentAnchor {
  if (target.kind === 'node') return { kind: 'node', nodeId: target.id };
  if (target.kind === 'edge') return { kind: 'edge', edgeId: target.id };
  return { kind: 'point', x: Math.round(target.x), y: Math.round(target.y) };
}
/**
 * The infinite canvas board: a Miro-style editable FlowGraph of artifact,
 * story, frame, and note cards joined by labeled connectors. Presentational and
 * controlled: every edit answers a new document through `onChange`, and the
 * caller owns loading, saving, and the conflict state.
 */
export function CanvasBoard({
  document,
  previews = {},
  mediaUrls = {},
  nodeTypes = [],
  status = 'saved',
  statusMessage,
  notice,
  height = 640,
  onChange,
  onOpenNode,
  onReload,
  onSaveCopy,
  historyKey,
  onRefresh,
  onSave,
  onRetry,
  onAskPo,
  onCheckPath,
  onSuggestPaths,
  sessionId,
  defaultSelectedIds = [],
  defaultPendingConnection,
  defaultAdding,
  defaultDropActive = false,
  defaultAddPath,
  defaultEditingNoteId,
  defaultComments = {},
}: CanvasBoardProps) {
  const t = useT();
  const [selectedIds, setSelectedIds] = useState<string[]>(defaultSelectedIds);
  const [pending, setPending] = useState<
    | {
        source: string;
        target: string;
        sides?: { source?: FlowGraphSide; target?: FlowGraphSide };
        /** Set when an existing connector is being edited rather than drawn. */
        edgeId?: string;
      }
    | undefined
  >(defaultPendingConnection);
  const [adding, setAdding] = useState<Exclude<CanvasAddableType, 'note'> | undefined>(defaultAdding);
  const [editingNoteId, setEditingNoteId] = useState(defaultEditingNoteId);
  const [renamingId, setRenamingId] = useState<string>();
  const [commenting, setCommenting] = useState(defaultComments.commenting ?? false);
  const [draft, setDraft] = useState(defaultComments.draft);
  const [openKey, setOpenKey] = useState(defaultComments.draft ? DRAFT : defaultComments.openThreadId);
  const [indexOpen, setIndexOpen] = useState(defaultComments.indexOpen ?? false);
  const [filter, setFilter] = useState<ThreadFilter>(defaultComments.filter ?? 'active');
  const [showResolved, setShowResolved] = useState(defaultComments.showResolved ?? false);
  const [centerOn, setCenterOn] = useState<CanvasPoint>();
  const [asking, setAsking] = useState<string>();
  const [threadError, setThreadError] = useState<{ id: string; message: string }>();
  const canvasRef = useRef<HTMLDivElement>(null);
  const [dropActive, setDropActive] = useState(defaultDropActive);
  // dragenter and dragleave fire for every child the pointer crosses; the outline goes when the count returns to zero.
  const dragDepth = useRef(0);
  // Edits from one event, such as a deleted card and then its connectors, build on each other, not each on this render's document.
  const lastEdit = useRef<{ base: CanvasBoardDocument; next: CanvasBoardDocument } | undefined>(undefined);
  const [history, setHistory] = useState<BoardHistory>(EMPTY_HISTORY);
  useEffect(() => setHistory(EMPTY_HISTORY), [historyKey]);
  const view = buildCanvasView(document, t);
  const editing = onChange !== undefined && status !== 'readonly' && status !== 'conflict' && status !== 'loading';
  const canvasHeight = Math.max(0, height - HEADER_HEIGHT - (status === 'conflict' ? BANNER_HEIGHT : 0));
  const comments = document.comments ?? [];
  const locked = status === 'conflict' ? 'conflict' : editing ? undefined : 'readonly';

  const steps = new Map<string, number>();
  for (const sequence of view.sequences)
    sequence.steps.forEach((step, index) => {
      if (!steps.has(step.nodeId)) steps.set(step.nodeId, index + 1);
    });

  const titleOf = (id: string) => view.nodes[id]?.title ?? id;
  const nodes: FlowGraphNode<CanvasBoardNode>[] = document.nodes.map((node) => {
    const size = node.size ?? defaultNodeSize(node.type);
    return { id: node.id, position: node.position, width: size.width, height: size.height, data: node };
  });
  const edges: FlowGraphEdge[] = document.edges.map((edge) => {
    const kind = edge.kind ?? 'link';
    const words = {
      value1: EDGE_KINDS.find((option) => option.kind === kind)?.label ?? kind,
      value2: titleOf(edge.source),
      value3: titleOf(edge.target),
      value4: edge.label ?? '',
    };
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      ...(edge.label ? { label: edge.label } : {}),
      ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
      ...(edge.targetHandle ? { targetHandle: edge.targetHandle } : {}),
      shape: kind === 'sequence' ? 'straight' : 'elbow',
      // A link is dashed and a flow solid, so the two kinds read apart at a glance.
      tone: kind === 'link' ? 'pending' : 'idle',
      ariaLabel: edge.label
        ? t(
            'infiniteCanvas.ui.value1ConnectorFromValue2ToValue3LabelledValue4',
            '{value1} connector from {value2} to {value3}, labelled {value4}',
            words,
          )
        : t(
            'infiniteCanvas.ui.value1ConnectorFromValue2ToValue3',
            '{value1} connector from {value2} to {value3}',
            words,
          ),
    };
  });
  const editEdge = (id: string) => {
    const edge = document.edges.find((candidate) => candidate.id === id);
    if (!editing || !edge) return;
    setAdding(undefined);
    setCommenting(false);
    setPending({ source: edge.source, target: edge.target, edgeId: edge.id });
  };
  const editedEdge = pending?.edgeId ? document.edges.find((edge) => edge.id === pending.edgeId) : undefined;

  const change = (update: (current: CanvasBoardDocument) => CanvasBoardDocument) => {
    if (!editing) return;
    const sameEvent = lastEdit.current?.base === document;
    const current = sameEvent ? lastEdit.current!.next : document;
    const next = update(current);
    if (next === current) return;
    lastEdit.current = { base: document, next };
    // One event is one undo step: a deleted card and then its connectors record only the board before both.
    if (!sameEvent && snapshotChanged(current, next))
      setHistory((previous) => ({
        past: [...previous.past, boardSnapshot(current)].slice(-HISTORY_LIMIT),
        future: [],
      }));
    onChange?.(next);
  };
  const travel = (from: 'past' | 'future') => {
    const stack = history[from];
    const snapshot = stack.at(-1);
    if (!editing || snapshot === undefined) return;
    const to = from === 'past' ? 'future' : 'past';
    setHistory({ ...history, [from]: stack.slice(0, -1), [to]: [...history[to], boardSnapshot(document)] });
    const next = applyBoardHistory(document, snapshot);
    lastEdit.current = { base: document, next };
    onChange?.(next);
  };
  const undo = editing && history.past.length > 0 ? () => travel('past') : undefined;
  const redo = editing && history.future.length > 0 ? () => travel('future') : undefined;
  const patchNodes = (patch: (node: CanvasBoardNode) => CanvasBoardNode) =>
    change((current) => ({ ...current, nodes: current.nodes.map(patch) }));

  /** The board point under a screen position inside the canvas, or the centre of what is on screen. */
  const boardPoint = (screen?: { x: number; y: number }): CanvasPoint => {
    const canvas = canvasRef.current;
    const viewport = canvas?.querySelector<HTMLElement>('.react-flow__viewport');
    const read =
      canvas && viewport
        ? screen
          ? viewportPoint(viewport.style.transform, screen.x, screen.y)
          : viewportCentre(viewport.style.transform, canvas.clientWidth, canvas.clientHeight)
        : undefined;
    return read ?? boardCentre(document);
  };
  const place = (input: CanvasNewNode, point = boardPoint()) => {
    change((current) => {
      const added = addCanvasNode(current, input, point);
      setSelectedIds([added.id]);
      if (input.type === 'note') setEditingNoteId(added.id);
      return added.document;
    });
  };
  // A Po reference dragged from another panel, such as an Artifacts row, becomes a card where it lands.
  const carriesReference = (event: DragEvent) =>
    editing && sessionId !== undefined && Array.from(event.dataTransfer.types).includes(PO_REFERENCE_DRAG_TYPE);
  const dropHandlers = {
    onDragEnter: (event: DragEvent<HTMLDivElement>) => {
      if (!carriesReference(event)) return;
      dragDepth.current += 1;
      setDropActive(true);
    },
    onDragLeave: (event: DragEvent<HTMLDivElement>) => {
      if (!carriesReference(event)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDropActive(false);
    },
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      if (!carriesReference(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    onDrop: (event: DragEvent<HTMLDivElement>) => {
      dragDepth.current = 0;
      setDropActive(false);
      if (!carriesReference(event) || sessionId === undefined) return;
      event.preventDefault();
      const reference = dropReferenceFrom(event.dataTransfer.getData(PO_REFERENCE_DRAG_TYPE), sessionId);
      if (reference === undefined) return;
      const box = event.currentTarget.getBoundingClientRect();
      setAdding(undefined);
      place(
        { type: 'artifact', ref: { path: reference } },
        boardPoint({ x: event.clientX - box.left, y: event.clientY - box.top }),
      );
    },
  };
  const startAdd = (type: CanvasAddableType) => {
    if (!editing) return;
    setPending(undefined);
    setCommenting(false);
    if (type === 'note') {
      setAdding(undefined);
      place({ type: 'note', text: NEW_NOTE_TEXT });
    } else setAdding(type);
  };

  /** Save first, then hand over: Po never reads a board older than the thread it was asked about. */
  const askPo = async (next: CanvasBoardDocument, id: string): Promise<boolean> => {
    setThreadError(undefined);
    if (onAskPo === undefined) {
      change(() => next);
      return true;
    }
    setAsking(id);
    try {
      await onAskPo({ document: next, threadId: id });
      return true;
    } catch (error) {
      setThreadError({ id, message: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      setAsking(undefined);
    }
  };
  const threadActions = (comment: CanvasBoardComment | undefined): ThreadActions => {
    const update = (patch: Parameters<typeof updateComment>[2]) => {
      if (comment) change((current) => updateComment(current, comment.id, patch));
    };
    /** Turns the draft into a saved thread and keeps it open under its new id. */
    const keepDraft = (body: string, threadStatus: 'open' | 'asked') => {
      if (!draft) return undefined;
      const added = addComment(document, draft.anchor, personSays(body), threadStatus);
      setDraft(undefined);
      setOpenKey(added.id);
      return added;
    };
    return {
      save: (body) => {
        if (!body) return;
        if (comment) return update({ status: 'open', message: personSays(body) });
        const added = keepDraft(body, 'open');
        if (added) change(() => added.document);
      },
      ask: async (body) => {
        if (!editing) return false;
        if (!comment) {
          const added = body ? keepDraft(body, 'asked') : undefined;
          return added ? askPo(added.document, added.id) : false;
        }
        const message = body ? { message: personSays(body) } : {};
        return askPo(updateComment(document, comment.id, { status: 'asked', ...message }), comment.id);
      },
      note: (body) => {
        if (body) update({ message: personSays(body) });
      },
      resolve: () => {
        update({ status: 'resolved' });
        setOpenKey(undefined);
      },
      reopen: () => update({ status: 'open' }),
      remove: () => {
        if (comment) change((current) => removeComment(current, comment.id));
        setOpenKey(undefined);
      },
      discard: () => {
        setDraft(undefined);
        setOpenKey(undefined);
      },
    };
  };
  /** Board boxes as saved, for jumping to a pin from the index. */
  const savedBox = (id: string) => {
    const node = document.nodes.find((candidate) => candidate.id === id);
    return node && { ...node.position, ...(node.size ?? defaultNodeSize(node.type)) };
  };
  const pickThread = (id: string) => {
    setIndexOpen(false);
    const comment = comments.find((candidate) => candidate.id === id);
    const [pin] = comment ? commentPins([comment], document.edges, savedBox) : [];
    if (pin) setCenterOn({ x: pin.x, y: pin.y });
    setOpenKey(id);
  };
  const toggleCommenting = () => {
    if (!editing) return;
    setAdding(undefined);
    setPending(undefined);
    setCommenting((current) => !current);
  };

  return (
    <div
      className="flex min-w-0 flex-col overflow-hidden bg-po-bg"
      style={{ height }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && commenting) setCommenting(false);
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z' && !typingTarget(event.target)) {
          const run = event.shiftKey ? redo : undo;
          if (run) {
            event.preventDefault();
            run();
          }
          return;
        }
        // Enter on a focused note card opens its text, as a double-click does; on a connector it opens its label and kind.
        const edgeId =
          event.target instanceof Element && event.target.matches('.react-flow__edge')
            ? event.target.getAttribute('data-id')
            : null;
        if (event.key === 'Enter' && edgeId && !commenting && editing) {
          event.preventDefault();
          editEdge(edgeId);
          return;
        }
        const focused = event.target instanceof HTMLElement && event.target.matches('.react-flow__node');
        const id = focused ? (event.target as HTMLElement).dataset.id : undefined;
        // F2 on a focused card renames it, as a double-click on its header does. A note's title is its text.
        if (event.key === 'F2' && editing && !commenting && id !== undefined) {
          const type = document.nodes.find((node) => node.id === id)?.type;
          event.preventDefault();
          if (type === 'note') setEditingNoteId(id);
          else if (type !== undefined) setRenamingId(id);
          return;
        }
        if (event.key !== 'Enter' || !editing || commenting || id === undefined) return;
        if (document.nodes.find((node) => node.id === id)?.type !== 'note') return;
        event.preventDefault();
        setEditingNoteId(id);
      }}
    >
      <div
        className="relative flex shrink-0 items-center gap-2 border-b border-po-border-soft px-2"
        style={{ height: HEADER_HEIGHT }}
      >
        <BoardHeader
          title={view.title}
          status={status}
          onRefresh={onRefresh}
          onSave={onSave}
          onRename={
            editing
              ? (title) =>
                  change((current) => {
                    const { title: _previous, ...rest } = current;
                    return title.trim() ? { ...rest, title: title.trim() } : rest;
                  })
              : undefined
          }
        />
        {status === 'error' ? <SaveErrorBanner message={statusMessage} onRetry={onRetry} /> : null}
        {notice && status !== 'error' ? (
          <span role="status" className="ml-4 min-w-0 truncate text-base text-po-dim" title={notice}>
            {notice}
          </span>
        ) : null}
        <ThreadsIndex
          comments={comments}
          titleOf={(comment) => commentTitle(document, comment.anchor, t)}
          open={indexOpen}
          onOpenChange={setIndexOpen}
          filter={filter}
          onFilter={setFilter}
          showResolved={showResolved}
          onShowResolved={setShowResolved}
          onPick={pickThread}
        />
      </div>
      {status === 'conflict' ? <ConflictBanner onReload={onReload} onSaveCopy={onSaveCopy} /> : null}
      <div ref={canvasRef} className="relative min-h-0 flex-1" {...dropHandlers}>
        <FlowGraph
          height={canvasHeight}
          nodes={nodes}
          edges={edges}
          overlay={({ zoom, box }) => {
            const shown = comments.filter(
              (comment) => comment.status !== 'resolved' || showResolved || comment.id === openKey,
            );
            const unsaved: CanvasBoardComment[] = draft
              ? [{ id: DRAFT, anchor: draft.anchor, status: 'open', messages: [] }]
              : [];
            return commentPins([...shown, ...unsaved], document.edges, box).map(({ comment, x, y, shift }) => {
              const saved = comment.id === DRAFT ? undefined : comment;
              return (
                <div
                  key={comment.id}
                  className="nopan nodrag pointer-events-auto absolute"
                  style={{
                    left: x,
                    top: y,
                    transform: `translate(-50%, -50%) scale(${1 / zoom}) translate(${shift.x}px, ${shift.y}px)`,
                  }}
                >
                  <ThreadPin
                    comment={saved}
                    title={commentTitle(document, comment.anchor, t)}
                    open={openKey === comment.id}
                    onOpen={() => {
                      setOpenKey(comment.id);
                      setIndexOpen(false);
                    }}
                    onClose={(hasText) => {
                      setOpenKey(undefined);
                      if (!saved && !hasText) setDraft(undefined);
                    }}
                    locked={locked}
                    sending={asking === comment.id}
                    error={threadError?.id === comment.id ? threadError.message : undefined}
                    initialBody={saved ? undefined : draft?.body}
                    actions={threadActions(saved)}
                  />
                </div>
              );
            });
          }}
          editable={{
            centerOn,
            onPlace:
              commenting && editing
                ? (target) => {
                    setDraft({ anchor: anchorFor(target) });
                    setOpenKey(DRAFT);
                    setCommenting(false);
                  }
                : undefined,
            selectedIds,
            onSelect: setSelectedIds,
            onNodesMove: (ids, positions) =>
              patchNodes((node) => {
                const index = ids.indexOf(node.id);
                const position = positions[index];
                return index === -1 || position === undefined ? node : { ...node, position };
              }),
            onNodesResize: (changes) =>
              change((current) =>
                resizeCanvasNodes(
                  current,
                  changes.map((entry) => {
                    const kind = previews[entry.id]?.kind;
                    return { ...entry, media: kind === 'image' || kind === 'html' || kind === 'video' };
                  }),
                ),
              ),
            onConnect: (source, target, sides) => {
              if (!editing) return;
              setAdding(undefined);
              setPending({ source, target, sides });
            },
            onDeleteNodes: (ids) => change((current) => removeNodes(current, ids)),
            onDeleteEdges: (ids) =>
              change((current) => {
                const detached = detachComments(current, [], ids);
                return { ...detached, edges: detached.edges.filter((edge) => !ids.includes(edge.id)) };
              }),
            onEdgeDoubleClick: editEdge,
          }}
          renderNode={(flowNode) => {
            const node = flowNode.data;
            const preview = previews[node.id];
            const card = (
              <CanvasNodeCard
                node={node}
                title={titleOf(node.id)}
                width={flowNode.width}
                height={flowNode.height}
                preview={preview}
                mediaUrl={mediaUrls[node.id]}
                sequenceStep={steps.get(node.id)}
                nodeType={nodeTypeFor(node, preview, nodeTypes)}
                sessionId={sessionId}
                onOpen={node.ref !== undefined && onOpenNode ? () => onOpenNode(node) : undefined}
                onEditNote={
                  editing && !commenting && node.type === 'note' ? () => setEditingNoteId(node.id) : undefined
                }
                onRename={editing && !commenting && node.type !== 'note' ? () => setRenamingId(node.id) : undefined}
                onFit={
                  editing &&
                  !commenting &&
                  node.ref !== undefined &&
                  (node.size === undefined || preview?.kind === 'image' || preview?.kind === 'html')
                    ? (media) => change((current) => fitCanvasNodeToMedia(current, node.id, node.ref, media))
                    : undefined
                }
                titleEdit={
                  editing && renamingId === node.id
                    ? {
                        save: (label) => {
                          setRenamingId(undefined);
                          if (label.trim() !== titleOf(node.id))
                            change((current) => relabelNode(current, node.id, label));
                        },
                        cancel: () => setRenamingId(undefined),
                      }
                    : undefined
                }
                noteEdit={
                  editing && editingNoteId === node.id
                    ? {
                        save: (text) => {
                          setEditingNoteId(undefined);
                          change((current) => setNoteText(current, node.id, text));
                        },
                        cancel: () => setEditingNoteId(undefined),
                      }
                    : undefined
                }
              />
            );
            // In comment mode the card under the pointer lights up rose: that is where the comment lands.
            return commenting ? <div className="h-full rounded-md ring-po-magenta hover:ring-2">{card}</div> : card;
          }}
        >
          <ToolRail
            onAdd={startAdd}
            onComment={toggleCommenting}
            onSelect={() => {
              setCommenting(false);
              setAdding(undefined);
            }}
            onUndo={undo}
            onRedo={redo}
            disabled={!editing}
            active={commenting ? 'comment' : (adding ?? 'select')}
          />
        </FlowGraph>
        {commenting ? (
          <div
            role="status"
            className="absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2 rounded-lg border border-po-edge-magenta bg-po-panel py-1 pl-3 pr-1 shadow-sm"
          >
            <MessageIcon aria-hidden className="size-3.5 shrink-0 text-po-magenta" />
            <span className="whitespace-nowrap text-sm text-po-hi">
              {t(
                'infiniteCanvas.ui.clickACardConnectorOrEmptySpotToComment',
                'Click a card, connector, or empty spot to comment.',
              )}
            </span>
            <Button variant="ghost" size="xs" onClick={() => setCommenting(false)}>
              {t('infiniteCanvas.ui.done', 'Done')}
            </Button>
          </div>
        ) : null}
        {dropActive ? (
          <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-lg border-2 border-dashed border-po-green">
            <span className="rounded-full border border-po-edge-green bg-po-panel px-4 py-1.5 text-base font-medium text-po-green shadow-sm">
              {t('infiniteCanvas.ui.dropToAddACard', 'Drop to add a card')}
            </span>
          </div>
        ) : null}
        {status === 'loading' && document.nodes.length === 0 ? <BoardLoading /> : null}
        {status !== 'loading' && document.nodes.length === 0 && adding === undefined && !commenting ? (
          <BoardEmptyState onAdd={editing ? startAdd : undefined} dropHint={editing && sessionId !== undefined} />
        ) : null}
        {adding ? (
          <AddNodeForm
            key={adding}
            type={adding}
            onCancel={() => setAdding(undefined)}
            onCheckPath={onCheckPath}
            onSuggest={onSuggestPaths}
            initialPath={defaultAddPath}
            onAdd={(input) => {
              setAdding(undefined);
              place(input);
            }}
          />
        ) : null}
        {pending ? (
          <ConnectPopover
            key={pending.edgeId ?? 'new'}
            sourceTitle={titleOf(pending.source)}
            targetTitle={titleOf(pending.target)}
            initial={editedEdge && { label: editedEdge.label ?? '', kind: editedEdge.kind ?? 'link' }}
            onCancel={() => setPending(undefined)}
            onConnect={(label, kind) => {
              const { source, target, sides, edgeId } = pending;
              setPending(undefined);
              change((current) =>
                edgeId
                  ? updateEdge(current, edgeId, { label, kind })
                  : connectNodes(current, {
                      source,
                      target,
                      label,
                      kind,
                      sourceHandle: sides?.source,
                      targetHandle: sides?.target,
                    }),
              );
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
