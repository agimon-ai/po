import { WORKFLOW_STEP_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { t, type TransientTab, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  CloseIcon,
  Kbd,
  ListIcon,
  OptionLabel,
  OptionRow,
  optionRowVariants,
  PlusIcon,
  SendIcon,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverFooter,
  PopoverTrigger,
  StopIcon,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { Data, Effect } from 'effect';
import {
  Children,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { PluginSurface } from '../../components/PluginSurface';
import { Region } from '../../components/Region';
import {
  type CompletionItem,
  type CompletionKind,
  TRIGGER_CHARS,
  commandCompletions,
  composerKey,
  triggerTokenAt,
} from '../../lib/composerCompletion';
import { HOST_SLOTS } from '../../lib/pluginRegistry';
import { registerPromptInput } from '../../lib/promptFocus';
import { uploadSessionAttachment } from '../../lib/sessionAsset';
import type { QueuedEntry } from '../../lib/sessionModel';
import { useRenderTrace } from '../../lib/uiTrace';
import { deliverRoom, useRoom, useTeamSession } from '../../stores/collaborationStore';
import { recipientIds } from '../../stores/composerPersistence';
import {
  editMentions,
  composerStore,
  isProtectedComposerDraft,
  offlineDraftBlockReason,
  setComposerDestination,
  type ComposerAttachment,
  type ComposerSessionState,
  inlineTextBytes,
  MAX_COMPOSER_UPLOAD_BYTES,
  MAX_COMPOSER_ATTACHMENTS,
  MAX_COMPOSER_IMAGE_BYTES,
  MAX_COMPOSER_TEXT_BYTES,
  MAX_COMPOSER_TOTAL_IMAGE_BYTES,
  MAX_COMPOSER_TOTAL_TEXT_BYTES,
  updateComposerState,
  useComposerState,
} from '../../stores/composerStore';
import { composerSubmissionStore, submitComposerDraft } from '../../stores/composerSubmissionStore';
import { menuStore } from '../../stores/menuStore';
import { cancelOutboxItem, enqueueOfflinePrompt, offlineOutboxStore } from '../../stores/offlineOutboxStore';
import { openPalette } from '../../stores/paletteStore';
import { sessionsStore } from '../../stores/sessionsStore';
import {
  abortRun,
  clearQueuedMessages,
  deleteQueuedMessage,
  promoteQueuedMessage,
  resumeQueuedMessages,
  useActiveSession,
} from '../../stores/sessionStore';
import { usePluginSlotProps } from '../../stores/usePluginSlotProps';
import { useToolPrompt } from '../../stores/useToolPrompt';
import { AgentLockPanel } from './AgentLockPanel';
import { ComposerPrompt } from './ComposerPrompt';
import { ComposerRailContext } from './ComposerRailContext';
import { MentionOptions, useOtherSessionMember, watchMentions } from './MentionOptions';
import { OfflineOutboxStrip } from './OfflineOutboxStrip';
import { Destination, PeopleDock } from './PeopleDock';
import { PlayActions } from './PlayActions';
import { QueueSheet } from './QueueSheet';

/** The input grows with the draft up to this many pixels, then scrolls. */
const MAX_INPUT_HEIGHT_PX = 192;

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const TEXT_EXTENSIONS = new Set([
  'c',
  'cpp',
  'css',
  'csv',
  'go',
  'h',
  'hpp',
  'html',
  'ini',
  'java',
  'js',
  'json',
  'jsonl',
  'jsx',
  'log',
  'md',
  'markdown',
  'py',
  'rb',
  'rs',
  'sh',
  'sql',
  'toml',
  'ts',
  'tsv',
  'tsx',
  'txt',
  'xml',
  'yaml',
  'yml',
]);

function isReadableText(file: File): boolean {
  const extension = file.name.toLowerCase().split('.').pop() ?? '';
  return file.type.startsWith('text/') || TEXT_EXTENSIONS.has(extension);
}

class FileReadError extends Data.TaggedError('FileReadError')<{ readonly message: string }> {}

function readDataUrl(file: File): Promise<string> {
  return Effect.runPromise(
    Effect.callback<string, FileReadError | DOMException>((resume) => {
      const reader = new FileReader();
      reader.onload = () =>
        typeof reader.result === 'string'
          ? resume(Effect.succeed(reader.result))
          : resume(Effect.fail(new FileReadError({ message: 'No file data' })));
      reader.onerror = () => resume(Effect.fail(reader.error ?? new FileReadError({ message: 'Could not read file' })));
      reader.readAsDataURL(file);
      return Effect.sync(() => {
        reader.abort();
      });
    }),
  );
}

/**
 * Stores a copy on the host so a tool can be handed the file by path. Images and
 * text still travel inline, so for them a failed upload only means no path.
 */
async function storedPath(sessionId: string, file: File): Promise<string | undefined> {
  try {
    return (await uploadSessionAttachment(sessionId, file)).path;
  } catch {
    return undefined; // Documented fallback: the inline copy is still sent.
  }
}

const tooManyAttachments = (): string =>
  t('webDashboard.session.tooManyAttachments', 'Only {max} attachments are allowed.', {
    max: String(MAX_COMPOSER_ATTACHMENTS),
  });

/** Why one more image or text file would break a total budget, or '' when it fits. */
function totalBudgetRejection(
  attachments: ComposerAttachment[],
  kind: ComposerAttachment['kind'],
  name: string,
  size: number,
): string {
  if (kind === 'image') {
    const imageBytes = attachments.reduce((total, item) => total + (item.kind === 'image' ? item.size : 0), 0);
    return imageBytes + size > MAX_COMPOSER_TOTAL_IMAGE_BYTES
      ? t('webDashboard.session.totalImageLimit', '{name} exceeds the 20 MB total image limit.', { name })
      : '';
  }
  if (kind === 'text' && inlineTextBytes(attachments) + size > MAX_COMPOSER_TOTAL_TEXT_BYTES) {
    return t('webDashboard.session.totalTextLimit', '{name} exceeds the 200 KB total text limit.', { name });
  }
  return '';
}

/**
 * Reads picked, pasted or dropped files into new attachments, numbered from
 * `current.nextAttachmentId` and budgeted after the ones already staged.
 */
export async function readComposerFiles(
  sessionId: string,
  files: File[],
  current: Pick<ComposerSessionState, 'attachments' | 'nextAttachmentId'>,
): Promise<Pick<ComposerSessionState, 'attachments' | 'attachmentError'>> {
  const next = [...current.attachments];
  const rejected: string[] = [];
  let attachmentId = current.nextAttachmentId;

  for (const file of files) {
    if (next.length >= MAX_COMPOSER_ATTACHMENTS) {
      rejected.push(tooManyAttachments());
      break;
    }
    const id = `attachment-${String(attachmentId++)}`;
    if (IMAGE_TYPES.has(file.type)) {
      if (file.size > MAX_COMPOSER_IMAGE_BYTES) {
        rejected.push(
          t('webDashboard.session.imageLimit', '{name} exceeds the 10 MB image limit.', { name: file.name }),
        );
        continue;
      }
      const overBudget = totalBudgetRejection(next, 'image', file.name, file.size);
      if (overBudget) {
        rejected.push(overBudget);
        continue;
      }
      try {
        const dataUrl = await readDataUrl(file);
        const path = file.size > MAX_COMPOSER_UPLOAD_BYTES ? undefined : await storedPath(sessionId, file);
        next.push({
          id,
          kind: 'image',
          name: file.name,
          size: file.size,
          dataUrl,
          data: dataUrl.slice(dataUrl.indexOf(',') + 1),
          mimeType: file.type,
          ...(path === undefined ? {} : { path }),
        });
      } catch {
        rejected.push(t('webDashboard.session.fileUnreadable', '{name} could not be read.', { name: file.name }));
      }
      continue;
    }
    if (!isReadableText(file)) {
      if (file.size > MAX_COMPOSER_UPLOAD_BYTES) {
        rejected.push(
          t('webDashboard.session.fileLimit', '"{name}" exceeds the 8 MB file limit.', { name: file.name }),
        );
        continue;
      }
      try {
        const stored = await uploadSessionAttachment(sessionId, file);
        next.push({
          id,
          kind: 'file',
          name: file.name,
          size: stored.size,
          mimeType: stored.mimeType,
          path: stored.path,
        });
      } catch {
        rejected.push(
          t('webDashboard.session.fileUploadFailed', '"{name}" could not be uploaded.', { name: file.name }),
        );
      }
      continue;
    }
    if (file.size > MAX_COMPOSER_TEXT_BYTES) {
      rejected.push(
        t('webDashboard.session.textFileLimit', '{name} exceeds the 100 KB text file limit.', { name: file.name }),
      );
      continue;
    }
    const overBudget = totalBudgetRejection(next, 'text', file.name, file.size);
    if (overBudget) {
      rejected.push(overBudget);
      continue;
    }
    try {
      const content = await file.text();
      const path = await storedPath(sessionId, file);
      next.push({
        id,
        kind: 'text',
        name: file.name,
        size: file.size,
        content,
        ...(path === undefined ? {} : { path }),
      });
    } catch {
      rejected.push(t('webDashboard.session.fileUnreadable', '{name} could not be read.', { name: file.name }));
    }
  }
  return { attachments: next.slice(current.attachments.length), attachmentError: rejected.join(' ') };
}

/**
 * Stages files on a session's composer. Reading and uploading are async, so
 * the batch reserves its ids and marks itself pending up front, then appends
 * to whatever the composer holds by the time it finishes: chips removed, a
 * message sent, or another batch staged meanwhile all stay as they are, and
 * the count and total budgets are checked again against that latest state.
 */
export async function addComposerFiles(sessionId: string, files: File[]): Promise<void> {
  if (files.length === 0 || isProtectedComposerDraft(composerStore.state[sessionId])) return;
  let current: Pick<ComposerSessionState, 'attachments' | 'nextAttachmentId'> = {
    attachments: [],
    nextAttachmentId: 0,
  };
  updateComposerState(sessionId, (state) => {
    current = state;
    return {
      ...state,
      nextAttachmentId: state.nextAttachmentId + files.length,
      pendingAttachments: state.pendingAttachments + 1,
    };
  });
  const read = await readComposerFiles(sessionId, files, current);
  if (composerStore.state[sessionId] === undefined) return; // The session left while the files were read.
  updateComposerState(sessionId, (state) => {
    if (isProtectedComposerDraft(state)) return state;
    const attachments = [...state.attachments];
    const rejected = read.attachmentError ? [read.attachmentError] : [];
    for (const attachment of read.attachments) {
      if (attachments.length >= MAX_COMPOSER_ATTACHMENTS) {
        const tooMany = tooManyAttachments();
        if (!read.attachmentError.includes(tooMany)) rejected.push(tooMany);
        break;
      }
      const overBudget = totalBudgetRejection(attachments, attachment.kind, attachment.name, attachment.size);
      if (overBudget) rejected.push(overBudget);
      else attachments.push(attachment);
    }
    return {
      ...state,
      attachments,
      attachmentError: rejected.join(' '),
      pendingAttachments: Math.max(0, state.pendingAttachments - 1),
    };
  });
}

interface CompletionState {
  kind: CompletionKind;
  /** Index of the trigger character in the draft. */
  tokenStart: number;
  query: string;
  items: CompletionItem[];
  selected: number;
}

/**
 * Whether accepting the highlighted item would leave the draft as it is. The
 * popup still shows what a longer name would complete to, but the keystroke
 * that would change nothing is handed back to the composer to send.
 */
function isCompletionRedundant(state: CompletionState): boolean {
  const item = state.items[state.selected];
  return item !== undefined && item.insert.trimEnd() === `${TRIGGER_CHARS[state.kind]}${state.query}`;
}

function ComposerQueueSheet(props: Omit<Parameters<typeof QueueSheet>[0], 'entries'>) {
  const entries = useActiveSession((state) => state.entries);
  return <QueueSheet {...props} entries={entries.filter((entry): entry is QueuedEntry => entry.kind === 'queued')} />;
}

/** Horizontal padding for the composer frame: a template column wrapper that already pads passes "none". */
export type ComposerInset = 'default' | 'none';
const insetClass = (inset: ComposerInset): string => (inset === 'none' ? 'px-0' : 'px-3 sm:px-5');

export function Composer({
  composerContext,
  quiet: quietFrame = false,
  play = false,
  composerActionsExternal = false,
  playControls,
  hudRecipient,
  onHudActionsChange,
  attachIcon,
  toolbar,
  destinationPortrait,
  attentionFocused = true,
  inset: requestedInset = 'default',
}: {
  composerContext?: TransientTab['composerContext'];
  /** A calmer frame for a template: short placeholder, no hint, Queue only during a run, icon-only send and abort. */
  quiet?: boolean;
  play?: boolean;
  /** The template mounts the action slot once in its own persistent control row. */
  composerActionsExternal?: boolean;
  playControls?: ReactNode;
  /** A labelled conversation HUD owns Escape for navigation, not abort. */
  hudRecipient?: string;
  onHudActionsChange?: (open: boolean) => void;
  attachIcon?: ReactNode;
  /** With a destination portrait, group template controls at the leading edge. */
  destinationPortrait?: (embedded: boolean) => ReactNode;
  toolbar?: ReactNode;
  attentionFocused?: boolean;
  /** "none" drops the horizontal padding so the frame aligns flush with a padded template column. */
  inset?: ComposerInset;
} = {}) {
  useRenderTrace('Composer');
  const rail = useContext(ComposerRailContext) && !play;
  const inset = rail ? 'none' : requestedInset;
  const quiet = quietFrame || play;
  const t = useT();
  const sessionId = useStore(sessionsStore, (state) => state.activeId);
  const sessionName = useStore(sessionsStore, (state) =>
    state.activeId === null ? undefined : state.byId[state.activeId]?.summary.name?.trim(),
  );
  const canInteract = useStore(sessionsStore, (state) =>
    state.activeId !== null ? state.byId[state.activeId]?.canInteract === true : false,
  );
  const dormant = useStore(sessionsStore, (state) =>
    state.activeId !== null ? state.byId[state.activeId]?.summary.dormant === true : false,
  );
  const attach = useStore(sessionsStore, (state) =>
    state.activeId !== null ? state.byId[state.activeId]?.attach : undefined,
  );
  const sessionProvenance = useStore(sessionsStore, (state) =>
    state.activeId !== null ? state.byId[state.activeId]?.summary.sessionProvenance : undefined,
  );
  const streaming = useActiveSession((state) => state.streaming);
  const lifecycle = useActiveSession((state) => state.lifecycle);
  const agentLocked = useActiveSession((state) => state.agentLocked);
  const active = lifecycle === null ? streaming : lifecycle.operation !== null;
  const aborting = lifecycle?.operation?.status === 'aborting';
  const queued = useActiveSession((state) =>
    state.lifecycle === null
      ? state.entries.reduce((count, entry) => count + Number(entry.kind === 'queued'), 0)
      : state.lifecycle.queue.length,
  );
  const commands = useActiveSession((state) => state.commands);
  const editorTextRequest = useActiveSession((state) => state.editorTextRequest);
  const prompt = useToolPrompt();
  const claimed = useStore(menuStore, (state) => state.claimed);
  const blocking = useActiveSession(
    (state) => state.dialog !== null && !(state.dialog.method === 'select' && claimed?.dialogId === state.dialog.id),
  );

  const room = useRoom(sessionId);
  const hasPeople = useOtherSessionMember(room);
  const composer = useComposerState(sessionId);
  const protectedDraft = isProtectedComposerDraft(composer);
  const { caret, dismissedToken, attachments, attachmentError, pendingAttachments } = composer;
  // Never feed protected text to assistant completions, offline delivery or plugin actions.
  const draft = protectedDraft ? '' : composer.draft;
  const team = (useTeamSession(sessionId, room) || !!composer.mentions?.length) && !!room;
  const busyTeam = team && active;
  const collaborative = !!room && quiet && !play;
  const [completionState, setCompletion] = useState<CompletionState | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!onHudActionsChange || !menuOpen) return;
    onHudActionsChange(true);
    return () => onHudActionsChange(false);
  }, [menuOpen, onHudActionsChange]);
  const [offlineError, setOfflineError] = useState('');
  const offlineItems = useStore(offlineOutboxStore, (items) =>
    sessionId === null ? [] : items.filter((item) => item.sessionId === sessionId),
  );
  const pendingSubmission = useStore(
    composerSubmissionStore,
    (pending) => sessionId !== null && pending.has(sessionId),
  );
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const connecting = attach === 'connecting' || attach === 'detached';
  const attached = canInteract && (attach === 'attached' || (dormant && connecting));
  const activeTrigger = useMemo(() => {
    const trigger = attached ? triggerTokenAt(draft, caret) : null;
    return trigger && dismissedToken !== trigger.start ? trigger : null;
  }, [attached, draft, caret, dismissedToken]);
  const commandItems = useMemo(
    () =>
      activeTrigger && (activeTrigger.kind === 'command' || activeTrigger.kind === 'skill')
        ? commandCompletions(commands, activeTrigger.kind, activeTrigger.query)
        : null,
    [activeTrigger, commands],
  );
  // Derive command/skill completions during render so Enter always sees the
  // current query instead of a stale effect frame.
  const completion: CompletionState | null =
    activeTrigger && (activeTrigger.kind === 'command' || activeTrigger.kind === 'skill')
      ? commandItems && commandItems.length > 0
        ? {
            kind: activeTrigger.kind,
            tokenStart: activeTrigger.start,
            query: activeTrigger.query,
            items: commandItems,
            selected:
              completionState?.kind === activeTrigger.kind &&
              completionState.tokenStart === activeTrigger.start &&
              completionState.query === activeTrigger.query &&
              completionState.selected < commandItems.length
                ? completionState.selected
                : 0,
          }
        : null
      : activeTrigger?.kind === 'file'
        ? completionState
        : null;
  const canCompose = canInteract && (attach === 'attached' || connecting);
  const offline = canInteract && !dormant && attach === 'offline' && sessionId !== null;
  const offlineSlashOrAttachment = offline && (draft.trim().startsWith('/') || attachments.length > 0);
  const canQueueOffline =
    offline &&
    !composer.mentions?.length &&
    !pendingSubmission &&
    pendingAttachments === 0 &&
    attachments.length === 0 &&
    draft.trim().length > 0 &&
    !draft.trim().startsWith('/');

  const queueOffline = async () => {
    if (!canQueueOffline || sessionId === null || isProtectedComposerDraft(composerStore.state[sessionId])) return;
    if (composerStore.state[sessionId] !== composer) return;
    const blocked = offlineDraftBlockReason(sessionId, { collaborative: team });
    if (blocked) {
      setOfflineError(blocked);
      return;
    }
    setOfflineError('');
    const result = await enqueueOfflinePrompt({
      authority: sessionId.includes('/') ? sessionId.slice(0, sessionId.indexOf('/')) : 'local',
      sessionId,
      message: draft,
    });
    if (!result.ok) {
      setOfflineError(result.error);
      return;
    }
    updateComposerState(sessionId, (state) =>
      state !== composer ? state : { ...state, draft: '', caret: 0, dismissedToken: null },
    );
  };

  // Completion and drag state are transient. The draft and attachments below
  // come from the newly focused session immediately after this reset, so the
  // reset is done during render rather than in an effect: a frame of the
  // previous session's popup would otherwise be painted over the new draft.
  const [shownSession, setShownSession] = useState(sessionId);
  const [shownPlay, setShownPlay] = useState(play);
  if (shownSession !== sessionId || shownPlay !== play) {
    setShownPlay(play);
    setShownSession(sessionId);
    setCompletion(null);
    setDraggingFiles(false);
    setMenuOpen(false);
    setOfflineError('');
  }

  // The completion popup and the '+' menu are two popovers over one composer,
  // and the completion one exempts its own anchor from outside clicks. Keeping
  // them mutually exclusive means that guard never has to reason about the
  // other's portalled content. Adjusted during render, like the session reset
  // above, so the menu is already gone in the frame the popup appears in.
  if (menuOpen && completion !== null) setMenuOpen(false);

  // Overlays hand the keyboard back here when they close. Re-registered when
  // a tool prompt stands the input down and again when it gives it back:
  // otherwise the ref stays as it was and every later hand-back goes nowhere.
  useEffect(() => registerPromptInput(inputRef.current, sessionId), [canInteract, dormant, prompt, sessionId]);

  useEffect(() => {
    if (editorTextRequest === null) return;
    updateComposerState(sessionId, (state) => {
      if (isProtectedComposerDraft(state)) return state;
      const draft = editorTextRequest.append
        ? `${state.draft}${state.draft && !/\s$/u.test(state.draft) ? ' ' : ''}${editorTextRequest.text}`
        : editorTextRequest.text;
      return { ...state, draft, caret: draft.length, dismissedToken: null };
    });
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      const length = inputRef.current?.value.length ?? 0;
      inputRef.current?.setSelectionRange(length, length);
    });
  }, [editorTextRequest, sessionId]);

  // Auto-grow: measure after every draft change so pasted stack traces are
  // actually visible instead of scrolling inside one line.
  const resize = useCallback((): void => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${String(Math.min(input.scrollHeight, MAX_INPUT_HEIGHT_PX))}px`;
  }, []);
  useEffect(() => resize(), [draft, resize, play]);

  const closeCompletion = useCallback((): void => {
    setCompletion(null);
  }, []);

  /** Esc dismisses the popup for the token being typed; edits re-arm it. */
  const dismissCompletion = useCallback((): void => {
    const trigger = triggerTokenAt(draft, caret);
    updateComposerState(sessionId, (state) => ({ ...state, dismissedToken: trigger?.start ?? null }));
    closeCompletion();
  }, [draft, caret, closeCompletion, sessionId]);

  // File mentions are fetched asynchronously; command/skill completions are
  // derived synchronously during render above.
  useEffect(() => {
    if (!activeTrigger || activeTrigger.kind !== 'file') {
      // eslint-disable-next-line react/set-state-in-effect -- the popup tracks an async, debounced search; closing it is the synchronous arm of that same effect.
      closeCompletion();
      return;
    }
    if (!sessionId) return;
    return watchMentions(sessionId, activeTrigger.query, false, (items) =>
      setCompletion((previous) => {
        const active =
          previous?.kind === 'file' &&
          previous.tokenStart === activeTrigger.start &&
          previous.query === activeTrigger.query
            ? previous.items[previous.selected]
            : undefined;
        return {
          kind: 'file',
          tokenStart: activeTrigger.start,
          query: activeTrigger.query,
          items,
          selected: Math.max(
            0,
            items.findIndex(
              (item) =>
                item.group === active?.group &&
                item.insert === active?.insert &&
                item.recipientId === active?.recipientId,
            ),
          ),
        };
      }),
    );
  }, [activeTrigger, closeCompletion, sessionId]);

  // Restore the caret at commit, before a new selection can supersede the completion.
  const completionCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const position = completionCaret.current;
    if (position === null) return;
    completionCaret.current = null;
    inputRef.current?.focus();
    inputRef.current?.setSelectionRange(position, position);
  });
  const accept = (state: CompletionState, index: number): void => {
    const item = state.items[index];
    if (!item) return;
    const next = draft.slice(0, state.tokenStart) + item.insert + draft.slice(caret);
    const position = state.tokenStart + item.insert.length;
    completionCaret.current = position;
    updateComposerState(sessionId, (current) => ({
      ...current,
      mentions: editMentions(current, next, { start: state.tokenStart, item }),
      draft: next,
      caret: position,
      dismissedToken: state.tokenStart,
    }));
  };

  const addFiles = useCallback(
    async (files: File[]): Promise<void> => {
      if (sessionId === null) return;
      await addComposerFiles(sessionId, files);
    },
    [sessionId],
  );

  const shortcutPending = useRef(false);
  const sendPeopleShortcut = async () => {
    if (!hasPeople || !room || shortcutPending.current || composerStore.state[room.sessionId] !== composer) return;
    shortcutPending.current = true;
    try {
      setOfflineError('');
      if (
        await deliverRoom(room, {
          kind: 'people_only',
          recipientIds: recipientIds(composer.mentions),
          message: draft,
          quotes: [],
          stagedIds: [],
        })
      ) {
        updateComposerState(sessionId, (current) =>
          current === composer ? { ...current, draft: '', caret: 0, dismissedToken: null } : current,
        );
      } else setOfflineError(t('webDashboard.mention.failed', 'Check the conversation before retrying.'));
    } catch {
      setOfflineError(t('webDashboard.mention.failed', 'Check the conversation before retrying.'));
    } finally {
      shortcutPending.current = false;
    }
  };
  const submit = (): void => {
    if (shortcutPending.current) return;

    const target =
      active && !busyTeam ? (lifecycle?.operation?.kind === 'run' ? lifecycle.operation.id : null) : undefined;
    void submitComposerDraft(sessionId, busyTeam ? 'queue' : 'submit', composerContext, {
      room: team ? room : undefined,
      targetOperationId: target,
    });
  };
  const queue = (): void => {
    void submitComposerDraft(sessionId, 'queue', composerContext, team ? { room } : undefined);
  };

  const placeholder = !canCompose
    ? t('webDashboard.session.placeholderWaiting', 'Waiting for the session…')
    : hudRecipient
      ? t('webDashboard.session.messageRecipient', 'Message {name}…', { name: hudRecipient })
      : play
        ? t('webDashboard.session.messagePo', 'Message Po…')
        : active && !busyTeam
          ? t('webDashboard.session.placeholderInterrupt', 'Interrupt the run and respond…')
          : quiet
            ? t('webDashboard.session.placeholderQuiet', 'Ask anything…')
            : t('webDashboard.session.placeholder', 'Ask anything · / for commands · $ for skills · @ for files…');
  const stopLabel = hudRecipient ? t('webDashboard.session.stop', 'Stop') : t('webDashboard.session.abort', 'Abort');
  const abortAction = (
    <Button
      // Stopping ends work in flight, so it reads as the destructive choice it is.
      variant="danger-outline"
      size={quiet && !aborting ? 'icon-md' : 'lg'}
      data-testid="composer-abort"
      disabled={aborting}
      onClick={() => abortRun(sessionId)}
      aria-label={quiet ? (aborting ? t('webDashboard.session.aborting', 'Aborting') : stopLabel) : undefined}
      title={
        hudRecipient ? undefined : quiet && !aborting ? t('webDashboard.session.abortEsc', 'Abort (esc)') : undefined
      }
      className={
        play && hudRecipient
          ? 'col-start-3 row-start-1 ml-2 min-h-11 min-w-11 rounded-full shadow-lg'
          : play
            ? 'col-start-3 row-start-1 ml-2 rounded-full shadow-lg'
            : quiet
              ? 'rounded-full'
              : undefined
      }
    >
      <StopIcon className="h-2 w-2 fill-current" />
      {quiet && !aborting ? null : aborting ? t('webDashboard.session.abortingEllipsis', 'Aborting…') : stopLabel}
    </Button>
  );

  if (!canInteract || room?.canInteract === false) return null;

  // A finished workflow step is history, never a session the composer may wake.
  if (dormant && sessionProvenance === WORKFLOW_STEP_SESSION_PROVENANCE) return null;

  const locked = prompt !== null || agentLocked || blocking || room?.state !== 'on';
  const peopleDock =
    attached && room?.canInteract && (hasPeople || protectedDraft || room.state !== 'on') ? (
      <PeopleDock key={JSON.stringify([sessionId, room.actorId])} room={room} locked={locked} />
    ) : null;

  // A tool waiting on an answer takes the input's place rather than opening
  // over the conversation: the transcript is what the reader needs in order
  // to answer, and there is nothing to type here until the agent is unblocked.
  if (prompt !== null) {
    // Inside the composer Region, so a person's composer customization frames prompts too.
    return (
      <div data-composer-shape={quiet ? 'quiet' : 'classic'} data-composer-inset={inset} className="contents">
        <Region slot={HOST_SLOTS.composerRegion} sessionId={sessionId}>
          <div data-po-region="composer" className={`flex min-h-0 flex-col pt-3 pb-2.5 ${insetClass(inset)}`}>
            <ComposerQueueSheet
              key={sessionId}
              sessionId={sessionId}
              count={queued}
              disabled={!attached || lifecycle === null || aborting}
              onClear={() => clearQueuedMessages(sessionId)}
              onDelete={(id) => deleteQueuedMessage(id, queued, sessionId)}
              onPromote={(id, operationId) => promoteQueuedMessage(id, operationId, sessionId)}
              onResume={() => resumeQueuedMessages(sessionId)}
              operationId={lifecycle?.operation?.id}
              paused={lifecycle?.paused}
            />
            {/* One panel surface; the frame matches the input radius and clips the prompt to it. */}
            <div
              data-testid="composer-prompt-frame"
              className={`flex min-h-0 flex-col overflow-hidden border border-po-edge-magenta bg-po-panel ${quiet ? 'rounded-2xl' : 'rounded-xl'}`}
            >
              <ComposerPrompt claim={prompt} sessionId={sessionId} />
            </div>
            {active ? <div className="mt-2 flex justify-end">{abortAction}</div> : null}
          </div>
        </Region>
        {peopleDock}
      </div>
    );
  }

  // A remote call can still ask the user something while the local agent is locked.
  if (agentLocked && sessionId !== null) {
    return (
      <div className={`shrink-0 pt-3 pb-2.5 ${insetClass(inset)}`}>
        <AgentLockPanel key={sessionId} sessionId={sessionId} />
        {peopleDock}
      </div>
    );
  }

  // Unclaimed dialogs are modal. Their dock must be inside the focus trap.
  if (blocking && room) return null;
  if (protectedDraft || (room && locked)) return peopleDock;

  const fileInput = (
    <>
      {/* prefer-shared-primitive: ignore -- iOS needs the native file input itself to cover the visible tap target. */}
      <input
        type="file"
        multiple
        disabled={!attached}
        aria-label={t('webDashboard.session.attachFiles', 'Attach files')}
        className="absolute inset-0 cursor-pointer opacity-0"
        data-testid="composer-file-input"
        onChange={(event) => {
          void addFiles(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = '';
          setMenuOpen(false);
        }}
      />
    </>
  );
  const actions = composerActionsExternal ? null : (
    <span className="contents" data-testid="composer-actions">
      <PluginSurface slot={HOST_SLOTS.composerActions} sessionId={sessionId} />
    </span>
  );
  const menu = (
    <span className="contents" data-testid="composer-menu-items">
      <PluginSurface slot={HOST_SLOTS.composerMenu} sessionId={sessionId} />
    </span>
  );
  const teamActions = (
    <>
      {busyTeam && lifecycle?.operation?.id ? (
        <Button
          className={play ? 'col-span-full' : undefined}
          variant="ghost"
          disabled={
            !attached ||
            aborting ||
            pendingSubmission ||
            pendingAttachments > 0 ||
            !draft.trim() ||
            !!attachments.length
          }
          onClick={() =>
            void submitComposerDraft(sessionId, 'submit', composerContext, {
              room,
              targetOperationId: lifecycle.operation?.id,
            })
          }
        >
          {t('webDashboard.session.addToReply', 'Add to reply')}
        </Button>
      ) : null}
      {busyTeam && hasPeople ? (
        <Button
          className={play ? 'col-span-full' : undefined}
          variant="ghost"
          disabled={!attached || pendingSubmission || pendingAttachments > 0}
          onClick={() =>
            setComposerDestination(room.sessionId, 'people_only', room.audienceRevision, room.participationRevision)
          }
        >
          {t('webDashboard.session.peopleOnly', 'People only')}
        </Button>
      ) : null}
    </>
  );
  const grouped = !!destinationPortrait && !play && !rail;
  const destination =
    room && hasPeople ? (
      <Destination
        room={room}
        portrait={grouped ? destinationPortrait?.(true) : undefined}
        disabled={!attached || pendingSubmission || pendingAttachments > 0}
      />
    ) : null;
  const canSubmit =
    canCompose && !pendingSubmission && pendingAttachments === 0 && (!!draft.trim() || attachments.length > 0);
  const canQueue = attach === 'attached' && !dormant && canSubmit;
  const sendLabel =
    (play || rail) && busyTeam
      ? t('webDashboard.session.queueAfterReply', 'Queue after reply')
      : quiet && (!room || play || rail)
        ? active
          ? t('webDashboard.session.steer', 'Steer')
          : t('webDashboard.session.send', 'Send')
        : undefined;
  const toggleMenu = (next: boolean) => {
    setMenuOpen(next);
    if (next) dismissCompletion();
  };
  // A person's own package may wrap the composer in every template; unwrapped it renders as is.
  const dock = (
    <Region slot={HOST_SLOTS.composerRegion} sessionId={sessionId}>
      <div
        data-po-region="composer"
        className={
          play || rail ? 'shrink-0' : collaborative ? insetClass(inset) : `shrink-0 pt-3 pb-2.5 ${insetClass(inset)}`
        }
      >
        <OfflineOutboxStrip
          key={`outbox:${sessionId}`}
          sessionId={sessionId}
          disabled={!offline || pendingSubmission || pendingAttachments > 0 || isProtectedComposerDraft(composer)}
          items={offlineItems}
          onCancel={(clientRequestId) => {
            void cancelOutboxItem(clientRequestId);
          }}
        />
        <ComposerQueueSheet
          key={sessionId}
          sessionId={sessionId}
          count={queued}
          disabled={!attached || lifecycle === null || aborting}
          onClear={() => clearQueuedMessages(sessionId)}
          onDelete={(id) => deleteQueuedMessage(id, queued, sessionId)}
          onPromote={(id, operationId) => promoteQueuedMessage(id, operationId, sessionId)}
          onResume={() => resumeQueuedMessages(sessionId)}
          operationId={lifecycle?.operation?.id}
          paused={lifecycle?.paused}
        />
        {busyTeam ? (
          <div className="flex flex-wrap items-center gap-3 pb-4">
            <span className="rounded-full bg-po-blue/10 px-3 py-1 text-po-blue">
              {t('webDashboard.session.replying', 'Replying')}
            </span>
          </div>
        ) : null}
        <Popover
          open={completion !== null}
          onOpenChange={(next) => {
            if (!next) dismissCompletion();
          }}
        >
          <PopoverAnchor asChild>
            <div
              ref={containerRef}
              onDragOver={(event) => {
                if (!attached || !event.dataTransfer.types.includes('Files')) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
                setDraggingFiles(true);
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingFiles(false);
              }}
              onDrop={(event) => {
                setDraggingFiles(false);
                if (!attached || event.dataTransfer.files.length === 0) return;
                event.preventDefault();
                void addFiles(Array.from(event.dataTransfer.files));
              }}
              className={
                play
                  ? 'group/play-composer relative grid grid-cols-[minmax(0,1fr)_auto_auto] items-center [&>p]:col-span-full'
                  : collaborative
                    ? 'relative space-y-2 rounded-2xl border border-po-border bg-po-panel p-3 shadow-sm focus-within:border-po-blue'
                    : `relative border transition-colors focus-within:border-po-blue/60 focus-within:ring-2 focus-within:ring-po-blue/10 ${quiet ? 'rounded-2xl' : 'rounded-xl'} ${
                        draggingFiles
                          ? 'border-po-blue bg-po-blue/5'
                          : active
                            ? 'border-po-edge-yellow'
                            : 'border-po-border'
                      }`
              }
            >
              {completion ? (
                <PopoverContent
                  side="top"
                  align="start"
                  sideOffset={8}
                  data-testid="composer-completion"
                  // The keys belong to the textarea, so the menu never takes
                  // focus; a click in the composer is a caret move, not a
                  // dismissal, which is why the anchor is exempt from outside.
                  onOpenAutoFocus={(event) => event.preventDefault()}
                  onCloseAutoFocus={(event) => event.preventDefault()}
                  onInteractOutside={(event) => {
                    if (containerRef.current?.contains(event.target as Node) === true) event.preventDefault();
                  }}
                  className="max-h-[min(16rem,40dvh,var(--radix-popover-content-available-height))] w-[420px] max-w-[85vw] rounded-md p-0 shadow-xl sm:max-h-[min(20rem,50dvh,var(--radix-popover-content-available-height))]"
                >
                  <div className="min-h-0 overflow-y-auto overscroll-contain" data-testid="composer-completion-options">
                    {completion.kind === 'file' ? (
                      <MentionOptions
                        items={completion.items}
                        selected={completion.selected}
                        select={(selected) => setCompletion({ ...completion, selected })}
                        accept={(i) => accept(completion, i)}
                        embedded
                      />
                    ) : (
                      completion.items.map((item, index) => (
                        <OptionRow
                          key={item.insert}
                          density="compact"
                          active={index === completion.selected}
                          data-testid={`composer-completion-item-${String(index)}`}
                          onMouseEnter={() => setCompletion({ ...completion, selected: index })}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            accept(completion, index);
                          }}
                          className="w-full items-baseline gap-2.5 rounded-none px-3 py-1.5"
                        >
                          {/* Capped so the detail beside it keeps room to read. */}
                          <span className="min-w-0 max-w-3/5 shrink-0 truncate text-base font-semibold text-po-hi">
                            {item.label}
                          </span>
                          {item.detail ? (
                            <OptionLabel density="compact" className="text-sm text-po-dim">
                              {item.detail}
                            </OptionLabel>
                          ) : null}
                        </OptionRow>
                      ))
                    )}
                  </div>
                  <PopoverFooter className="py-1">
                    <span className="flex items-center gap-1.5">
                      <Kbd>{t('webDashboard.session.keyTab', 'tab')}</Kbd>{' '}
                      {t('webDashboard.session.completionOr', 'or')}{' '}
                      <Kbd>{t('webDashboard.session.keyEnter', 'enter')}</Kbd>{' '}
                      {t('webDashboard.session.completionCompletes', 'completes')} ·{' '}
                      <Kbd>{t('webDashboard.session.keyEsc', 'esc')}</Kbd>{' '}
                      {t('webDashboard.session.completionCloses', 'closes')}
                    </span>
                  </PopoverFooter>
                </PopoverContent>
              ) : null}
              <div
                className={
                  play
                    ? 'row-start-1 flex min-w-0 items-center rounded-l-3xl border border-r-0 border-po-hi/25 bg-po-panel/80 pl-1 shadow-lg backdrop-blur-xl group-focus-within/play-composer:border-po-green'
                    : collaborative
                      ? 'flex min-w-0 items-start'
                      : 'flex min-w-0 items-start px-3 pt-3 sm:px-4 sm:pt-3.5'
                }
              >
                {play ? (
                  <PlayActions
                    composerActionsExternal={composerActionsExternal}
                    sessionId={sessionId}
                    tapered={!!hudRecipient}
                    open={menuOpen}
                    onOpenChange={toggleMenu}
                    fileInput={fileInput}
                    canQueue={canQueue}
                    queue={queue}
                    destination={destination}
                    controls={
                      playControls || toolbar ? (
                        <>
                          {playControls}
                          {toolbar}
                        </>
                      ) : null
                    }
                    actions={actions}
                    menu={menu}
                  />
                ) : null}
                <Textarea
                  variant="bare"
                  ref={inputRef}
                  data-testid="composer-input"
                  aria-label={
                    !hudRecipient && sessionName && canCompose && !protectedDraft
                      ? t('webDashboard.session.composerForSession', 'Message in session: {name}', {
                          name: sessionName,
                        })
                      : placeholder
                  }
                  aria-controls={completion?.kind === 'file' ? 'composer-mentions' : undefined}
                  aria-activedescendant={
                    completion?.kind === 'file' && completion.items.length
                      ? 'composer-mention-' + String(completion.selected)
                      : undefined
                  }
                  value={draft}
                  disabled={!canCompose && !offline}
                  onChange={(event) => {
                    updateComposerState(sessionId, (state) => ({
                      ...state,
                      draft: event.target.value,
                      caret: event.target.selectionStart,
                      dismissedToken: null,
                    }));
                  }}
                  onClick={(event) =>
                    updateComposerState(sessionId, (state) => ({
                      ...state,
                      caret: event.currentTarget.selectionStart,
                    }))
                  }
                  onPaste={(event) => {
                    const files = Array.from(event.clipboardData.files);
                    if (files.length === 0) return;
                    event.preventDefault();
                    void addFiles(files);
                  }}
                  onKeyUp={(event) =>
                    updateComposerState(sessionId, (state) => ({
                      ...state,
                      caret: event.currentTarget.selectionStart,
                    }))
                  }
                  onKeyDown={(event) => {
                    const key = composerKey(event, event.nativeEvent.isComposing);
                    if (key === 'ignore') return;
                    if (key !== 'plain') {
                      event.preventDefault();
                      if (key === 'primary') submit();
                      else if (
                        room &&
                        attached &&
                        !pendingSubmission &&
                        !pendingAttachments &&
                        !attachments.length &&
                        !composer.quotes?.length &&
                        draft.trim()
                      )
                        void sendPeopleShortcut();
                      return;
                    }
                    // The TUI's leader key: space with nothing typed opens Leader Space.
                    if (event.key === ' ' && draft === '') {
                      event.preventDefault();
                      openPalette();
                      return;
                    }
                    if (completion) {
                      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                        event.preventDefault();
                        const delta = event.key === 'ArrowDown' ? 1 : -1;
                        const count = completion.items.length;
                        if (!count) return;
                        setCompletion({ ...completion, selected: (completion.selected + delta + count) % count });
                        return;
                      }
                      if (event.key === 'Tab') {
                        event.preventDefault();
                        accept(completion, completion.selected);
                        return;
                      }
                      // Enter completes, unless the token is already the whole
                      // thing: completing then would only add a space, so the
                      // keystroke would read as doing nothing and the reader would
                      // have to press enter twice to send what they had typed.
                      if (event.key === 'Enter' && !isCompletionRedundant(completion)) {
                        event.preventDefault();
                        accept(completion, completion.selected);
                        return;
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        dismissCompletion();
                        return;
                      }
                    }
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      submit();
                    }
                    if (!hudRecipient && event.key === 'Escape' && active && !aborting) {
                      event.preventDefault();
                      abortRun(sessionId);
                    }
                  }}
                  rows={collaborative ? 2 : 1}
                  placeholder={
                    attached && (collaborative || (!quiet && !active))
                      ? [placeholder, t('webDashboard.session.newLine', 'Shift + Enter for a new line')].join(' · ')
                      : placeholder
                  }
                  className={
                    play
                      ? 'min-h-6 min-w-0 flex-1 border-l border-po-hi/20 px-3 text-base leading-6'
                      : collaborative
                        ? 'min-h-12 w-full text-lg'
                        : 'min-h-12 min-w-0 flex-1 text-lg leading-relaxed'
                  }
                />
              </div>
              {attachments.length > 0 ? (
                <div className="col-span-full flex flex-wrap gap-1.5 px-3.5 pt-2" data-testid="composer-attachments">
                  {attachments.map((attachment) => (
                    <span
                      key={attachment.id}
                      data-testid={`composer-attachment-${attachment.id}`}
                      className="flex max-w-full items-center gap-1.5 rounded border border-po-border bg-po-panel px-1.5 py-1 text-sm text-po-dim"
                    >
                      {attachment.kind === 'image' ? (
                        <img src={attachment.dataUrl} alt="" className="h-6 w-6 rounded object-cover" />
                      ) : (
                        <span className="font-semibold text-po-hi">
                          {attachment.kind === 'context'
                            ? t('webDashboard.session.attachmentKindContext', 'CTX')
                            : attachment.kind === 'file'
                              ? t('webDashboard.session.attachmentKindFile', 'FILE')
                              : t('webDashboard.session.attachmentKindText', 'TXT')}
                        </span>
                      )}
                      <span className="max-w-40 truncate">{attachment.name}</span>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={t('webDashboard.session.removeAttachment', 'Remove {name}', {
                          name: attachment.name,
                        })}
                        className="text-po-faint hover:text-po-text"
                        onClick={() => {
                          updateComposerState(sessionId, (state) => ({
                            ...state,
                            attachments: state.attachments.filter((item) => item.id !== attachment.id),
                            attachmentError: '',
                          }));
                        }}
                      >
                        <CloseIcon className="h-2.5 w-2.5" />
                      </Button>
                    </span>
                  ))}
                </div>
              ) : null}
              {attachmentError ? (
                <p role="alert" data-testid="composer-attachment-error" className="px-3.5 pt-1.5 text-sm text-po-red">
                  {attachmentError}
                </p>
              ) : null}
              {offlineSlashOrAttachment ? (
                <p data-testid="composer-offline-hint" className="px-3.5 pt-1.5 text-xs text-po-dim">
                  {t(
                    'webDashboard.session.offlineOnlineOnlyHint',
                    'Slash commands and attachments send while online only.',
                  )}
                </p>
              ) : null}
              {offlineError ? (
                <p role="alert" data-testid="composer-offline-error" className="px-3.5 pt-1.5 text-sm text-po-red">
                  {offlineError}
                </p>
              ) : null}
              <div
                className={
                  play
                    ? 'contents'
                    : rail
                      ? collaborative
                        ? 'flex min-w-0 items-center gap-1'
                        : 'flex min-w-0 items-center gap-1 p-2'
                      : collaborative
                        ? 'flex flex-wrap items-center gap-2'
                        : 'flex flex-wrap items-center gap-2 px-2 pt-2 pb-2.5 sm:flex-nowrap sm:px-3 sm:pb-3'
                }
              >
                {!play && (
                  <>
                    {grouped && (
                      <>
                        {destination ?? destinationPortrait?.(false)}
                        {toolbar}
                        <span className="min-w-0 flex-1" />
                      </>
                    )}
                    <Popover open={menuOpen} onOpenChange={toggleMenu}>
                      <PopoverTrigger asChild>
                        <Button
                          variant="ghost"
                          size={collaborative ? undefined : 'icon-md'}
                          data-testid="composer-attach"
                          title={t('webDashboard.session.addToMessage', 'Add to this message')}
                          aria-label={t('webDashboard.session.addToMessage', 'Add to this message')}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          className={attachIcon ? 'shrink-0 rounded-full p-0' : 'shrink-0 text-po-dim'}
                        >
                          {attachIcon ?? <PlusIcon className="size-4" />}
                        </Button>
                      </PopoverTrigger>
                      {menuOpen ? (
                        <PopoverContent
                          side="top"
                          align={grouped ? 'end' : 'start'}
                          sideOffset={8}
                          data-testid="composer-menu"
                          className="w-56 rounded-md p-1.5 shadow-xl"
                          // A menu entry is a way out of the menu: whatever a plugin
                          // opens, the menu has done its part. The upload row is the
                          // exception, because its click opens the file chooser and
                          // unmounting the input under it would strand the pick.
                          onClick={(event) => {
                            const clicked = event.target as Element | null;
                            if (clicked?.closest('[data-testid="composer-attach-row"]')) return;
                            setMenuOpen(false);
                          }}
                        >
                          {/* prefer-shared-primitive: ignore -- OptionRow is a button, and a file input may not nest inside one. */}
                          <label
                            aria-disabled={!attached}
                            data-testid="composer-attach-row"
                            className={`relative overflow-hidden text-base font-medium text-po-text hover:bg-po-tint-blue ${optionRowVariants(
                              { density: 'compact' },
                            )} ${attached ? '' : 'pointer-events-none opacity-40'}`}
                          >
                            <PlusIcon className="h-3 w-3 shrink-0" />
                            <span className="min-w-0 flex-1 truncate">
                              {t('webDashboard.session.fileUpload', 'File upload')}
                            </span>
                            {fileInput}
                          </label>
                          {quiet ? (
                            <OptionRow
                              density="compact"
                              data-testid="composer-queue"
                              onClick={queue}
                              disabled={!canQueue}
                              title={t('webDashboard.session.queueTitle', 'Deliver after the current run settles')}
                              className="w-full text-base font-medium text-po-text disabled:opacity-40"
                            >
                              <ListIcon aria-hidden className="h-3 w-3 shrink-0" />
                              <span className="min-w-0 flex-1 truncate text-left">
                                {t('webDashboard.session.queueMessage', 'Queue message')}
                              </span>
                            </OptionRow>
                          ) : null}
                          {rail && (busyTeam ? teamActions : destination)}
                          {menu}
                        </PopoverContent>
                      ) : null}
                    </Popover>
                    {!grouped && (
                      <>
                        {!rail && destination}
                        {toolbar}
                        {destinationPortrait?.(false)}
                        <span className="min-w-0 flex-1" />
                      </>
                    )}
                  </>
                )}
                {quiet || busyTeam || !active ? null : (
                  <span data-testid="composer-hint" className="text-sm text-po-dim max-md:hidden">
                    {aborting
                      ? t('webDashboard.session.hintAbortRequested', 'Abort requested · waiting for the turn to stop')
                      : t('webDashboard.session.hintSteer', 'Enter steers the run · esc aborts')}
                  </span>
                )}
                {active && !quiet ? abortAction : null}
                {!play && actions}
                {active && quiet ? abortAction : null}
                {offline ? (
                  <Button
                    variant="outline"
                    size={quiet ? 'sm' : 'lg'}
                    className={play ? 'col-span-full' : undefined}
                    data-testid="composer-queue-offline"
                    onClick={() => void queueOffline()}
                    disabled={!canQueueOffline}
                    title={t(
                      'webDashboard.session.sendWhenOnlineTitle',
                      'Save this prompt and send automatically when reconnected',
                    )}
                  >
                    {t('webDashboard.session.sendWhenOnline', 'Send when online')}
                  </Button>
                ) : null}
                {!rail && teamActions}
                {quiet || busyTeam ? null : (
                  <Button
                    variant="outline"
                    size="lg"
                    data-testid="composer-queue"
                    onClick={queue}
                    disabled={!canQueue}
                    title={t('webDashboard.session.queueTitle', 'Deliver after the current run settles')}
                  >
                    {t('webDashboard.session.queue', 'Queue')}
                  </Button>
                )}
                <Button
                  variant={play ? 'ghost' : 'primary'}
                  size={rail ? 'icon-md' : collaborative ? undefined : quiet ? 'icon-md' : 'lg'}
                  data-testid="composer-send"
                  onClick={submit}
                  loading={pendingSubmission}
                  disabled={!canSubmit || (active && !attached)}
                  aria-label={sendLabel}
                  title={
                    active && sendLabel && !busyTeam ? t('webDashboard.session.steerTitle', 'Steer the run') : sendLabel
                  }
                  className={
                    play
                      ? 'col-start-2 row-start-1 h-full w-11 rounded-l-none rounded-r-3xl border border-l-0 border-po-hi/25 bg-po-panel/80 p-0 text-po-green shadow-lg backdrop-blur-xl group-focus-within/play-composer:border-po-green disabled:text-po-green/60 disabled:opacity-100'
                      : collaborative
                        ? undefined
                        : quiet
                          ? 'rounded-full disabled:opacity-60'
                          : 'gap-2 px-3 disabled:opacity-60 sm:px-4'
                  }
                >
                  {pendingSubmission || (room && !play && !rail) ? null : (
                    <SendIcon aria-hidden className={play ? 'size-5 rotate-45 fill-current' : 'size-4'} />
                  )}
                  {play || rail
                    ? null
                    : busyTeam
                      ? t('webDashboard.session.queueAfterReply', 'Queue after reply')
                      : quiet && !room
                        ? null
                        : active
                          ? t('webDashboard.session.steer', 'Steer')
                          : t('webDashboard.session.send', 'Send')}
                </Button>
              </div>
            </div>
          </PopoverAnchor>
        </Popover>
      </div>
    </Region>
  );
  return (
    <div data-composer-shape={quiet ? 'quiet' : 'classic'} data-composer-inset={inset} className="contents">
      {attentionFocused && !blocking && sessionId && (attached || offline) ? (
        <ComposerAttention sessionId={sessionId} />
      ) : null}
      {dock}
    </div>
  );
}

function ComposerAttention({ sessionId }: { sessionId: string }) {
  const slots = usePluginSlotProps(sessionId);
  return Children.toArray(slots.renderSlot(HOST_SLOTS.composerAttention))[0] ?? null;
}
