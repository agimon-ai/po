import { t, useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Badge,
  type BadgeTone,
  Button,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  Dot,
  EmptyState,
  LoaderIcon,
  MessageIcon,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverHeader,
  PopoverTrigger,
  SparklesIcon,
  Spinner,
  Switch,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useId, useRef, useState, type ComponentType } from 'react';

import type { CanvasBoardComment, CanvasBoardCommentStatus } from '../../../../../types/canvasBoard';
import { THREAD_FILTERS, type ThreadFilter } from '../_lib/canvasView';

/**
 * Comment threads drawn on the board: a pin per thread with its conversation in an anchored popover, and the header
 * index that lists and filters every thread. Rose marks the person's open threads, jade marks Po's turn and the one
 * filled action, and a resolved thread goes quiet.
 */

type ThreadStatus = CanvasBoardCommentStatus | 'draft';

const LOOK: Record<
  ThreadStatus,
  { label: string; tone: BadgeTone; pin: string; Icon: ComponentType<{ className?: string }> }
> = {
  draft: {
    get label() {
      return t('infiniteCanvas.ui.draft', 'Draft');
    },
    tone: 'magenta',
    pin: 'border-2 border-dashed border-po-magenta bg-po-tint-magenta text-po-magenta',
    Icon: MessageIcon,
  },
  open: {
    get label() {
      return t('infiniteCanvas.ui.open', 'Open');
    },
    tone: 'magenta',
    pin: 'border-2 border-po-magenta bg-po-tint-magenta text-po-magenta',
    Icon: MessageIcon,
  },
  asked: {
    get label() {
      return t('infiniteCanvas.ui.waitingOnPo', 'Waiting on Po');
    },
    tone: 'green',
    pin: 'border-2 border-po-edge-green bg-po-tint-green text-po-green',
    Icon: LoaderIcon,
  },
  replied: {
    get label() {
      return t('infiniteCanvas.ui.poReplied', 'Po replied');
    },
    tone: 'green',
    pin: 'border-2 border-po-green bg-po-tint-green text-po-green',
    Icon: SparklesIcon,
  },
  resolved: {
    get label() {
      return t('infiniteCanvas.ui.resolved', 'Resolved');
    },
    tone: 'neutral',
    pin: 'border border-po-border bg-po-panel text-po-dim',
    Icon: CheckIcon,
  },
};

export interface ThreadActions {
  /** Saves the text as a new thread, or as a reply that leaves the thread open. */
  save: (body: string) => void;
  /** Saves, then hands the thread to Po; answers whether Po got it. */
  ask: (body: string) => Promise<boolean>;
  /** Adds context while Po works, without asking again. */
  note: (body: string) => void;
  resolve: () => void;
  reopen: () => void;
  remove: () => void;
  /** Throws the unsaved draft away. */
  discard: () => void;
}

export interface ThreadPinProps {
  /** Absent for a draft the person has not saved yet. */
  comment?: CanvasBoardComment;
  title: string;
  open: boolean;
  onOpen: () => void;
  /** `hasText` keeps a closed draft on the board so nothing typed is lost. */
  onClose: (hasText: boolean) => void;
  /** Why the thread cannot change right now. */
  locked?: 'conflict' | 'readonly';
  sending?: boolean;
  error?: string;
  /** Story and test seed for the composer. */
  initialBody?: string;
  actions: ThreadActions;
}

function StatusIcon({ status }: { status: ThreadStatus }) {
  const { Icon } = LOOK[status];
  return <Icon className={`size-3.5 ${status === 'asked' ? 'animate-spin motion-reduce:animate-none' : ''}`} />;
}

/** One thread: the pin on the board and, while open, its conversation beside it. */
export function ThreadPin({
  comment,
  title,
  open,
  onOpen,
  onClose,
  locked,
  sending = false,
  error,
  initialBody = '',
  actions,
}: ThreadPinProps) {
  const t = useT();
  const status: ThreadStatus = comment?.status ?? 'draft';
  const look = LOOK[status];
  const messages = comment?.messages ?? [];
  const [body, setBody] = useState(initialBody);
  const [noting, setNoting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const text = body.trim();
  const editable = locked === undefined;
  const latestPo = status === 'replied' ? messages.map((message) => message.author).lastIndexOf('po') : -1;
  const composing = editable
    ? status === 'draft' || status === 'open' || status === 'replied' || (status === 'asked' && noting)
    : body !== '';

  const finish = () => {
    setBody('');
    setNoting(false);
  };
  const save = () => {
    actions.save(text);
    finish();
  };
  const note = () => {
    actions.note(text);
    finish();
  };
  const ask = async () => {
    if (await actions.ask(text)) finish();
  };
  const canAsk = editable && !sending && (status === 'open' || text !== '');

  return (
    <Popover open={open} onOpenChange={(next) => (next ? onOpen() : onClose(text !== ''))}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${title}: ${look.label}${messages.length === 1 ? t('infiniteCanvas.ui.count.message', ', {count} message', { count: messages.length }) : messages.length > 1 ? t('infiniteCanvas.ui.count.messages', ', {count} messages', { count: messages.length }) : ''}`}
          className={`relative flex size-7 cursor-pointer items-center justify-center rounded-full shadow-sm outline-none transition-transform before:absolute before:-inset-1 before:rounded-full hover:scale-110 focus-visible:ring-2 focus-visible:ring-po-green motion-reduce:transition-none ${look.pin} ${open ? 'scale-110 ring-2 ring-po-bg' : ''}`}
        >
          <StatusIcon status={status} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="right"
        sideOffset={12}
        collisionPadding={12}
        updatePositionStrategy="always"
        hideWhenDetached
        aria-label={t('infiniteCanvas.ui.value1Thread', '{value1} thread', { value1: title })}
        className="w-80"
        onOpenAutoFocus={(event) => {
          // Straight to the composer when there is one; otherwise Radix focuses the first control.
          if (!field.current) return;
          event.preventDefault();
          field.current.focus();
        }}
      >
        <PopoverHeader>
          <span className="min-w-0 truncate text-sm font-semibold text-po-hi">{title}</span>
          <span className="flex shrink-0 items-center gap-1">
            <Badge tone={look.tone} size="xs">
              {look.label}
            </Badge>
            <PopoverClose asChild>
              <Button variant="ghost" size="icon" aria-label={t('infiniteCanvas.ui.closeThread', 'Close thread')}>
                <CloseIcon className="size-3.5" />
              </Button>
            </PopoverClose>
          </span>
        </PopoverHeader>
        {comment?.anchor.kind === 'point' && comment.anchor.detachedFrom ? (
          <p className="px-3 pt-2 text-sm text-po-dim">
            {t('infiniteCanvas.ui.detachedFromValue1Removed', 'Detached from {value1} (removed)', {
              value1: comment.anchor.detachedFrom,
            })}
          </p>
        ) : null}
        {messages.length > 0 ? (
          <ol className="flex max-h-56 flex-col gap-3 overflow-y-auto px-3 py-2.5">
            {messages.map((message, index) => (
              <li key={`${message.createdAt}-${index}`} className="flex flex-col gap-1">
                <span className="flex items-center gap-1.5 text-sm font-semibold" title={message.createdAt}>
                  {message.author === 'po' ? (
                    <>
                      <Dot tone="green" />
                      {/* no-untranslated-jsx: ignore - Po is the product name. */}
                      <span className="text-po-green">Po</span>
                    </>
                  ) : (
                    <span className="text-po-hi">{t('infiniteCanvas.ui.you', 'You')}</span>
                  )}
                </span>
                <p
                  className={`whitespace-pre-wrap break-words text-base text-po-text ${index === latestPo ? 'border-l-2 border-po-green pl-2.5' : ''}`}
                >
                  {message.body}
                </p>
              </li>
            ))}
          </ol>
        ) : null}
        {status === 'asked' ? (
          <div className="mx-3 mb-2.5 flex items-center gap-2 rounded-md border border-po-edge-green bg-po-tint-green px-2.5 py-1.5 text-sm text-po-hi">
            <Spinner className="shrink-0 text-po-green motion-reduce:animate-none" />
            {t(
              'infiniteCanvas.ui.waitingOnPoRepliesAppearHereWhenReady',
              'Waiting on Po. Replies appear here when ready.',
            )}
          </div>
        ) : null}
        {locked === 'conflict' ? (
          <p className="mx-3 mb-2.5 rounded-md border border-po-edge-magenta bg-po-tint-magenta px-2.5 py-1.5 text-sm text-po-hi">
            {t('infiniteCanvas.ui.reloadTheBoardBeforeUpdatingComments', 'Reload the board before updating comments.')}
          </p>
        ) : null}
        {locked === 'readonly' ? (
          <p className="px-3 pb-2.5 text-sm text-po-dim">
            {t(
              'infiniteCanvas.ui.thisBoardIsReadOnlyCommentsCannotBeEditedHere',
              'This board is read-only. Comments cannot be edited here.',
            )}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="mx-3 mb-2.5 flex items-start gap-1.5 text-sm text-po-hi">
            <AlertIcon aria-hidden className="mt-px size-3.5 shrink-0 text-po-red" />
            {error}
          </p>
        ) : null}
        {composing ? (
          <div className={`px-3 pb-2.5 ${messages.length === 0 ? 'pt-2.5' : ''}`}>
            <Textarea
              ref={field}
              rows={3}
              className="w-full"
              maxLength={2000}
              readOnly={!editable}
              aria-label={
                status === 'draft'
                  ? t('infiniteCanvas.ui.newComment', 'New comment')
                  : status === 'asked'
                    ? t('infiniteCanvas.ui.noteForPo', 'Note for Po')
                    : t('infiniteCanvas.ui.reply', 'Reply')
              }
              placeholder={
                status === 'draft'
                  ? t('infiniteCanvas.ui.addACommentOrAskPo', 'Add a comment or ask Po...')
                  : t('infiniteCanvas.ui.replyOrAskPo', 'Reply or ask Po...')
              }
              value={body}
              onChange={(event) => setBody(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
                event.preventDefault();
                if (status === 'asked') {
                  if (text) note();
                } else if (canAsk) void ask();
              }}
            />
          </div>
        ) : null}
        <ThreadFooter
          status={status}
          editable={editable}
          hasText={text !== ''}
          canAsk={canAsk}
          sending={sending}
          noting={noting}
          confirming={confirming}
          copyable={locked === 'conflict' && text !== ''}
          on={{
            save,
            note,
            ask: () => void ask(),
            noting: setNoting,
            confirming: setConfirming,
            copy: () => void navigator.clipboard?.writeText(body),
            resolve: actions.resolve,
            reopen: actions.reopen,
            remove: actions.remove,
            discard: actions.discard,
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/** The thread's actions: at most one filled jade button, and the one that fits the thread's turn. */
function ThreadFooter({
  status,
  editable,
  hasText,
  canAsk,
  sending,
  noting,
  confirming,
  copyable,
  on,
}: {
  status: ThreadStatus;
  editable: boolean;
  hasText: boolean;
  canAsk: boolean;
  sending: boolean;
  noting: boolean;
  confirming: boolean;
  copyable: boolean;
  on: {
    save: () => void;
    note: () => void;
    ask: () => void;
    noting: (value: boolean) => void;
    confirming: (value: boolean) => void;
    copy: () => void;
    resolve: () => void;
    reopen: () => void;
    remove: () => void;
    discard: () => void;
  };
}) {
  const t = useT();
  if (!editable) {
    if (!copyable) return null;
    return (
      <div className="flex justify-end border-t border-po-border-soft px-3 py-2">
        <Button variant="ghost" size="sm" onClick={on.copy}>
          <CopyIcon className="size-3.5" />
          {t('infiniteCanvas.ui.copyText', 'Copy text')}
        </Button>
      </div>
    );
  }
  const askButton = (variant: 'primary' | 'outline') => (
    <Button variant={variant} size="sm" disabled={!canAsk} loading={sending} onClick={on.ask}>
      {sending ? t('infiniteCanvas.ui.sending', 'Sending') : t('infiniteCanvas.ui.askPo', 'Ask Po')}
    </Button>
  );
  const row = 'flex items-center justify-between gap-2 border-t border-po-border-soft px-3 py-2';
  if (status === 'draft') {
    return (
      <div className={row}>
        <Button variant="ghost" size="sm" onClick={on.discard}>
          {t('infiniteCanvas.ui.cancel', 'Cancel')}
        </Button>
        <span className="flex gap-1.5">
          <Button variant="outline" size="sm" disabled={!hasText} onClick={on.save}>
            {t('infiniteCanvas.ui.save', 'Save')}
          </Button>
          {askButton('primary')}
        </span>
      </div>
    );
  }
  if (status === 'open') {
    return (
      <div className={row}>
        <Button variant="ghost" size="sm" onClick={on.resolve}>
          {t('infiniteCanvas.ui.resolve', 'Resolve')}
        </Button>
        <span className="flex gap-1.5">
          <Button variant="outline" size="sm" disabled={!hasText} onClick={on.save}>
            {t('infiniteCanvas.ui.addReply', 'Add reply')}
          </Button>
          {askButton('primary')}
        </span>
      </div>
    );
  }
  if (status === 'asked') {
    return (
      <div className={row}>
        <Button variant="ghost" size="sm" onClick={on.resolve}>
          {t('infiniteCanvas.ui.resolve', 'Resolve')}
        </Button>
        {noting ? (
          <span className="flex gap-1.5">
            <Button variant="ghost" size="sm" onClick={() => on.noting(false)}>
              {t('infiniteCanvas.ui.cancel', 'Cancel')}
            </Button>
            <Button variant="outline" size="sm" disabled={!hasText} onClick={on.note}>
              {t('infiniteCanvas.ui.addNote', 'Add note')}
            </Button>
          </span>
        ) : (
          <Button variant="ghost" size="sm" onClick={() => on.noting(true)}>
            {t('infiniteCanvas.ui.addNote', 'Add note')}
          </Button>
        )}
      </div>
    );
  }
  if (status === 'replied') {
    return (
      <div className={row}>
        <Button variant="ghost" size="sm" disabled={!hasText} onClick={on.save}>
          {t('infiniteCanvas.ui.addReply', 'Add reply')}
        </Button>
        <span className="flex gap-1.5">
          {askButton('outline')}
          <Button variant="primary" size="sm" onClick={on.resolve}>
            <CheckIcon className="size-3.5" />
            {t('infiniteCanvas.ui.resolve', 'Resolve')}
          </Button>
        </span>
      </div>
    );
  }
  if (confirming) {
    return (
      <div className={row}>
        <span className="text-sm text-po-hi">{t('infiniteCanvas.ui.deleteThisThread', 'Delete this thread?')}</span>
        <span className="flex gap-1.5">
          <Button variant="ghost" size="sm" onClick={() => on.confirming(false)}>
            {t('infiniteCanvas.ui.cancel', 'Cancel')}
          </Button>
          <Button variant="danger-outline" size="sm" onClick={on.remove}>
            {t('infiniteCanvas.ui.delete', 'Delete')}
          </Button>
        </span>
      </div>
    );
  }
  return (
    <div className={row}>
      <Button variant="ghost" size="sm" onClick={() => on.confirming(true)}>
        {t('infiniteCanvas.ui.delete', 'Delete')}
      </Button>
      <Button variant="outline" size="sm" onClick={on.reopen}>
        {t('infiniteCanvas.ui.reopen', 'Reopen')}
      </Button>
    </div>
  );
}

const EMPTY: Record<ThreadFilter, { title: string; body: string }> = {
  active: {
    get title() {
      return t('infiniteCanvas.ui.noOpenThreads', 'No open threads');
    },
    get body() {
      return t(
        'infiniteCanvas.ui.pickTheCommentToolToLeaveANoteOnAnyCardConnectorOrSpot',
        'Pick the comment tool to leave a note on any card, connector, or spot.',
      );
    },
  },
  waiting: {
    get title() {
      return t('infiniteCanvas.ui.nothingWaitingOnPo', 'Nothing waiting on Po');
    },
    get body() {
      return t(
        'infiniteCanvas.ui.askPoFromAnyCommentThreadAndRepliesWillAppearHere',
        'Ask Po from any comment thread and replies will appear here.',
      );
    },
  },
  resolved: {
    get title() {
      return t('infiniteCanvas.ui.noResolvedThreads', 'No resolved threads');
    },
    get body() {
      return t(
        'infiniteCanvas.ui.resolvedThreadsStayHereSoYouCanReviewOrReopenThemLater',
        'Resolved threads stay here so you can review or reopen them later.',
      );
    },
  },
  all: {
    get title() {
      return t('infiniteCanvas.ui.noCommentsYet', 'No comments yet');
    },
    get body() {
      return t(
        'infiniteCanvas.ui.pickTheCommentToolToLeaveANoteOnAnyCardConnectorOrSpot',
        'Pick the comment tool to leave a note on any card, connector, or spot.',
      );
    },
  },
};

export interface ThreadsIndexProps {
  comments: readonly CanvasBoardComment[];
  titleOf: (comment: CanvasBoardComment) => string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  filter: ThreadFilter;
  onFilter: (filter: ThreadFilter) => void;
  showResolved: boolean;
  onShowResolved: (show: boolean) => void;
  /** Jumps to a thread's pin and opens it. */
  onPick: (id: string) => void;
}

/** The header button counting live threads, and the list it opens. */
export function ThreadsIndex({
  comments,
  titleOf,
  open,
  onOpenChange,
  filter,
  onFilter,
  showResolved,
  onShowResolved,
  onPick,
}: ThreadsIndexProps) {
  const t = useT();
  const switchId = useId();
  // A picked row hands focus to the thread it opens, so closing the list must not pull focus back to the button.
  const picked = useRef(false);
  const active = comments.filter((comment) => comment.status !== 'resolved');
  const dot = active.some((comment) => comment.status === 'open') ? 'magenta' : active.length > 0 ? 'green' : undefined;
  const keep = THREAD_FILTERS.find((entry) => entry.id === filter)?.keep ?? (() => true);
  const shown = comments.filter((comment) => keep(comment.status));
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="ml-auto shrink-0">
          <MessageIcon className="size-3.5" />
          {active.length === 0
            ? t('infiniteCanvas.ui.comments', 'Comments')
            : active.length === 1
              ? t('infiniteCanvas.ui.count.thread', '{count} thread', { count: active.length })
              : t('infiniteCanvas.ui.count.threads', '{count} threads', { count: active.length })}
          {dot ? <Dot tone={dot} /> : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-72"
        aria-label={t('infiniteCanvas.ui.threads', 'Threads')}
        onCloseAutoFocus={(event) => {
          if (picked.current) event.preventDefault();
          picked.current = false;
        }}
      >
        <div
          role="group"
          aria-label={t('infiniteCanvas.ui.showThreads', 'Show threads')}
          className="m-2 flex gap-1 rounded-md bg-po-deep p-0.5"
        >
          {THREAD_FILTERS.map((option) => (
            <Button
              key={option.id}
              type="button"
              aria-pressed={filter === option.id}
              variant={filter === option.id ? 'subtle' : 'ghost'}
              size="xs"
              className={filter === option.id ? 'flex-1 text-po-hi shadow-sm' : 'flex-1'}
              onClick={() => onFilter(option.id)}
            >
              {option.label(t)}
            </Button>
          ))}
        </div>
        {shown.length > 0 ? (
          <ul className="flex max-h-72 flex-col overflow-y-auto px-1 pb-1">
            {shown.map((comment) => {
              const look = LOOK[comment.status];
              const latest = comment.messages.at(-1)?.body ?? '';
              return (
                <li key={comment.id}>
                  <Button
                    variant="ghost"
                    size="card"
                    onClick={() => {
                      picked.current = true;
                      onPick(comment.id);
                    }}
                  >
                    <span className="flex min-w-0 items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-sm font-semibold text-po-hi">{titleOf(comment)}</span>
                      <Badge tone={look.tone} size="xs" className="shrink-0">
                        {look.label}
                      </Badge>
                    </span>
                    <span className="truncate text-sm font-normal text-po-dim">{latest}</span>
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState
            surface="plain"
            icon={<MessageIcon />}
            title={EMPTY[filter].title}
            description={EMPTY[filter].body}
            className="pt-1"
          />
        )}
        <div className="flex items-center justify-between gap-3 border-t border-po-border-soft px-3 py-2">
          <label htmlFor={switchId} className="text-sm text-po-text">
            {t('infiniteCanvas.ui.showResolvedOnBoard', 'Show resolved on board')}
          </label>
          <Switch id={switchId} checked={showResolved} onCheckedChange={onShowResolved} />
        </div>
      </PopoverContent>
    </Popover>
  );
}
