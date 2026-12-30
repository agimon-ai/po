import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  LockIcon,
  PlusIcon,
  Textarea,
} from '@agimon-ai/po-web-components';
import { Effect } from 'effect';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { composerKey, triggerTokenAt, type CompletionItem } from '../../lib/composerCompletion';
import { dashboardLogger } from '../../lib/dashboardLogger';
import { type Collaboration, currentRoom, deliverRoom } from '../../stores/collaborationStore';
import { recipientIds } from '../../stores/composerPersistence';
import {
  editMentions,
  composerStore,
  MAX_COMPOSER_ATTACHMENTS,
  setComposerDestination,
  updateComposerState,
  useComposerState,
} from '../../stores/composerStore';
import { MentionOptions, watchMentions } from './MentionOptions';

function selectPeople(room: Collaboration) {
  if (composerStore.state[room.sessionId]?.destination !== 'people_only')
    setComposerDestination(room.sessionId, 'people_only', room.audienceRevision, room.participationRevision);
}
export function Destination({
  room,
  portrait,
  locked = false,
  disabled = false,
  onProtected,
}: {
  room: Collaboration;
  portrait?: ReactNode;
  locked?: boolean;
  disabled?: boolean;
  onProtected?: () => void;
}) {
  const t = useT();
  const draft = useComposerState(room.sessionId);
  const people = locked || draft.destination === 'people_only';
  return (
    <Button
      className={portrait ? 'rounded-full pl-0' : 'rounded-full'}
      variant="outline"
      disabled={locked || disabled || !room.canInteract}
      onClick={() => {
        if (!people) {
          selectPeople(room);
          return;
        }
        if (draft.draft || draft.quotes?.length) {
          onProtected?.();
          return;
        }
        for (const { stagedId } of draft.stagedAttachments ?? [])
          void room.data.cancelHumanAttachment({ stagedId }).catch((error: unknown) =>
            dashboardLogger.warn('Failed to cancel staged human attachment:', {
              errorName: error instanceof Error ? error.name : typeof error,
            }),
          );
        setComposerDestination(room.sessionId, 'assistant', room.audienceRevision, room.participationRevision);
      }}
    >
      {!people && portrait}
      {people
        ? t('webDashboard.session.peopleOnly', 'People only')
        : t('webDashboard.session.assistantPeople', 'Assistant + people')}
      {portrait && <ChevronDownIcon aria-hidden className="size-4" />}
    </Button>
  );
}

export async function stagePrivateFile(room: Collaboration, file: File) {
  const { sessionId, data } = room;
  if (!file.size || file.size > 1048576 || currentRoom(sessionId) !== room) throw new Error('Invalid attachment');
  selectPeople(room);
  const initial = composerStore.state[sessionId];
  if (
    initial?.destination !== 'people_only' ||
    (initial.stagedAttachments?.length ?? 0) >= MAX_COMPOSER_ATTACHMENTS ||
    initial.pendingAttachments
  )
    throw new Error('Unavailable');
  // A switch away and back must not revive an earlier batch.
  const batch = [...initial.attachments];
  updateComposerState(sessionId, (state) => ({ ...state, attachments: batch, pendingAttachments: 1 }));
  const valid = () => {
    const state = composerStore.state[sessionId];
    return (
      currentRoom(sessionId)?.refresh === room.refresh &&
      state?.destination === 'people_only' &&
      state.attachments === batch &&
      state.pendingAttachments === 1
    );
  };
  try {
    const base64 = await Effect.runPromise(
      Effect.callback<string, DOMException | null>((resume) => {
        const reader = new FileReader();
        reader.onload = () =>
          resume(Effect.succeed(typeof reader.result === 'string' ? (reader.result.split(',')[1] ?? '') : ''));
        reader.onerror = () => resume(Effect.fail(reader.error));
        reader.readAsDataURL(file);
        return Effect.sync(() => {
          reader.abort();
        });
      }),
    );
    if (!valid()) return;
    const staged = await data.stageHumanAttachment({
      base64,
      fileName: file.name,
      mediaType: file.type || 'application/octet-stream',
    });
    if (!valid()) {
      await data.cancelHumanAttachment({ stagedId: staged.stagedId });
      return;
    }
    updateComposerState(sessionId, (state) => ({
      ...state,
      stagedAttachments: [...(state.stagedAttachments ?? []), { ...staged, stagingScope: 'people_only' }],
    }));
  } finally {
    updateComposerState(sessionId, (state) =>
      state.attachments === batch ? { ...state, pendingAttachments: 0 } : state,
    );
  }
}

export function PeopleDock({ room, locked }: { room: Collaboration; locked: boolean }) {
  const t = useT();
  const { sessionId } = room;
  const state = useComposerState(sessionId);
  const privateDraft = state.destination === 'people_only' ? state : undefined;
  const draft = privateDraft?.draft ?? '';
  const staged = privateDraft?.stagedAttachments ?? [];
  const [error, setError] = useState(false);
  const [protectedNotice, setProtectedNotice] = useState(false);
  const [sending, setSending] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const disabled = sending || !!state.pendingAttachments || !room.canInteract;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const trigger = triggerTokenAt(draft, state.caret);
  const token = trigger?.kind === 'file' && trigger.start !== state.dismissedToken ? trigger : undefined;
  const query = token?.query;
  const [list, setList] = useState<{ items: CompletionItem[]; selected: number }>({ items: [], selected: 0 });
  useEffect(() => {
    if (query === undefined) return;
    return watchMentions(sessionId, query, true, (items) =>
      setList(({ items: old, selected }) => ({
        items,
        selected: Math.max(
          0,
          items.findIndex(
            (item) =>
              item.insert === old[selected]?.insert &&
              item.group === old[selected]?.group &&
              item.recipientId === old[selected]?.recipientId,
          ),
        ),
      })),
    );
  }, [sessionId, query]);
  function pick(index: number) {
    const item = list.items[index];
    if (!token || !item || disabled) return;
    const next = draft.slice(0, token.start) + item.insert + draft.slice(state.caret);
    const caret = token.start + item.insert.length;
    updateComposerState(sessionId, (current) =>
      current !== privateDraft
        ? current
        : {
            ...current,
            draft: next,
            mentions: editMentions(current, next, { start: token.start, item }),
            caret,
            dismissedToken: token.start,
          },
    );
    requestAnimationFrame(() => textarea.current?.setSelectionRange(caret, caret));
  }
  async function send() {
    if (disabled || !draft.trim() || !privateDraft || composerStore.state[sessionId] !== privateDraft) return;
    if (
      privateDraft.audienceRevision !== room.audienceRevision ||
      privateDraft.participationRevision !== room.participationRevision ||
      staged.some((item) => item.stagingScope !== 'people_only' || item.expiresAt <= Date.now())
    ) {
      setError(true);
      return;
    }
    setSending(true);
    try {
      const admitted = await deliverRoom(room, {
        kind: 'people_only',
        recipientIds: recipientIds(privateDraft.mentions),
        message: draft,
        quotes: [...(privateDraft.quotes ?? [])],
        stagedIds: staged.map((item) => item.stagedId),
      });
      setError(!admitted);
      if (admitted)
        updateComposerState(sessionId, (current) =>
          current !== privateDraft ? current : { ...current, draft: '', caret: 0, quotes: [], stagedAttachments: [] },
        );
    } catch (error: unknown) {
      dashboardLogger.warn('Failed to deliver people-only message:', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      setError(true);
    } finally {
      setSending(false);
    }
  }
  const upload = (file?: File) => {
    if (file && !disabled) {
      setError(false);
      void stagePrivateFile(room, file).catch((error: unknown) => {
        dashboardLogger.warn('Failed to stage private attachment:', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        setError(true);
      });
    }
  };
  return (
    <div className="space-y-4">
      <div
        className="space-y-2 rounded-2xl border border-po-border bg-po-panel p-3 shadow-sm focus-within:border-po-blue"
        onKeyDown={(event) => event.stopPropagation()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          upload(e.dataTransfer.files[0]);
        }}
      >
        <div className="flex items-center gap-2 px-2 font-medium">
          <LockIcon className="size-4" />
          {t('webDashboard.session.hiddenFromAssistants', 'People only · Hidden from assistants')}
        </div>
        {token ? (
          <MentionOptions
            items={list.items}
            selected={list.selected}
            accept={pick}
            select={(selected) => setList({ ...list, selected })}
          />
        ) : null}
        <Textarea
          ref={textarea}
          aria-controls={token ? 'composer-mentions' : undefined}
          aria-activedescendant={token && list.items.length ? 'composer-mention-' + String(list.selected) : undefined}
          onClick={(event) => {
            const caret = event.currentTarget.selectionStart;
            updateComposerState(sessionId, (current) => (current === privateDraft ? { ...current, caret } : current));
          }}
          variant="bare"
          aria-label={t('webDashboard.session.message', 'Message')}
          rows={2}
          className="w-full text-lg"
          value={draft}
          disabled={sending || !room.canInteract}
          placeholder={[
            t('webDashboard.session.writeMessage', 'Write a message or type @'),
            t('webDashboard.session.newLine', 'Shift + Enter for a new line'),
          ].join(' · ')}
          onChange={(event) => {
            selectPeople(room);
            setError(false);
            const text = event.target.value;
            const caret = event.target.selectionStart;
            updateComposerState(sessionId, (current) =>
              current.destination !== 'people_only'
                ? current
                : { ...current, draft: text, caret, dismissedToken: null },
            );
          }}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              upload(e.clipboardData.files[0]);
            }
          }}
          onKeyDown={(e) => {
            const key = composerKey(e, e.nativeEvent.isComposing);
            if (key === 'ignore') return;
            if (key === 'plain' && token) {
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                pick(list.selected);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                updateComposerState(sessionId, (current) => ({ ...current, dismissedToken: token.start }));
                return;
              }
              if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                const count = list.items.length;
                if (count)
                  setList({ ...list, selected: (list.selected + (e.key === 'ArrowUp' ? -1 : 1) + count) % count });
                return;
              }
            }
            if (e.key === 'Enter') {
              e.preventDefault();
              void send();
            }
          }}
        />
        {staged.map(({ stagedId }, index) => (
          <Button
            key={stagedId}
            variant="outline"
            disabled={disabled}
            onClick={() => {
              updateComposerState(sessionId, (current) => ({
                ...current,
                stagedAttachments: current.stagedAttachments?.filter((item) => item.stagedId !== stagedId),
              }));
              void room.data.cancelHumanAttachment({ stagedId }).catch((error: unknown) => {
                dashboardLogger.warn('Failed to cancel staged human attachment:', {
                  errorName: error instanceof Error ? error.name : typeof error,
                });
                setError(true);
              });
            }}
          >
            {t('webDashboard.session.removePrivateAttachment', 'Remove attachment {n}', { n: String(index + 1) })}
          </Button>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          {/* prefer-shared-primitive: ignore -- native file chooser triggered by the upload action. */}
          <input
            ref={input}
            type="file"
            hidden
            onChange={(e) => {
              upload(e.currentTarget.files?.[0]);
              e.currentTarget.value = '';
            }}
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                disabled={disabled}
                aria-label={t('webDashboard.session.messageActions', 'Message actions')}
              >
                <PlusIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start">
              <DropdownMenuItem onSelect={() => input.current?.click()}>
                {t('webDashboard.session.fileUpload', 'File upload')}
              </DropdownMenuItem>
              <DropdownMenuItem disabled>{t('webDashboard.session.queueMessage', 'Queue message')}</DropdownMenuItem>
              <DropdownMenuItem disabled>
                {t('webDashboard.session.promptTemplate', 'Prompt template')}
              </DropdownMenuItem>
              <DropdownMenuItem disabled>{t('webDashboard.session.secret', 'Secret')}</DropdownMenuItem>
              <DropdownMenuItem disabled>
                {t('webDashboard.session.sendToSession', 'Send to session…')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Destination room={room} locked={locked} disabled={sending} onProtected={() => setProtectedNotice(true)} />
          <Button
            className="ml-auto"
            variant="primary"
            disabled={disabled || !draft.trim()}
            onClick={() => void send()}
          >
            {t('webDashboard.session.sendToPeople', 'Send to people')}
          </Button>
        </div>
      </div>
      {error || (protectedNotice && draft) || locked ? (
        <p role="status" className="break-words px-2">
          {error
            ? t(
                'webDashboard.session.privateFailure',
                'Check the conversation before retrying. Your draft stays in People only.',
              )
            : protectedNotice && draft
              ? t(
                  'webDashboard.session.clearProtected',
                  'Clear this protected draft before switching to the assistant.',
                )
              : t('webDashboard.session.privateDraft', 'This draft stays in People only.')}
        </p>
      ) : null}
    </div>
  );
}
