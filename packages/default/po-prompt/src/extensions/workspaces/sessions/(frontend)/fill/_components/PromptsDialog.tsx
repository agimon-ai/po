import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { SavedPromptView } from '../../../../../../types/webPrompts';
import { commitDraft, type DraftState, draftOf, EMPTY_DRAFT } from '../../_lib/promptsActions';
import { deleteSavedPrompt, saveSavedPrompt } from '../_lib/promptsApi';
import { PromptEditor } from './PromptEditor';
import { PromptPickerList } from './PromptPickerList';

/**
 * The prompt picker, opened from the activity dock.
 *
 * DESIGN PATTERNS:
 * - Picking inserts into the draft. Only the composer submits.
 * - Managing is secondary and lives in the same dialog, because a library with
 *   no way to fix an entry is a library nobody trusts.
 * - This file is chrome and state; the rows are PromptPickerList.
 *
 * AVOID:
 * - Inserting without an interactive session.
 */

export interface PromptsDialogProps {
  open: boolean;
  prompts: readonly SavedPromptView[];
  loading: boolean;
  loadError: string;
  initialDraft?: DraftState;
  sessionId: string | null;
  onOpenChange: (open: boolean) => void;
  onReload: () => Promise<void>;
  onInsert: WebPluginSlotProps['handoffComposerDraft'];
}

type Confirmation = { kind: 'remove'; prompt: SavedPromptView } | { kind: 'replace'; name: string };

export function PromptsDialog({
  open,
  prompts,
  loading,
  loadError,
  initialDraft,
  sessionId,
  onOpenChange,
  onReload,
  onInsert,
}: PromptsDialogProps) {
  const t = useT();
  const [filter, setFilter] = useState('');
  const [draft, setDraft] = useState<DraftState | undefined>(initialDraft);
  const [confirmation, setConfirmation] = useState<Confirmation | undefined>(undefined);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open && initialDraft) setDraft(initialDraft);
  }, [initialDraft, open]);
  const [busy, setBusy] = useState(false);

  const resetView = (): void => {
    setFilter('');
    setDraft(undefined);
    setConfirmation(undefined);
    setError('');
  };

  const changeOpen = (next: boolean): void => {
    if (!next) resetView();
    onOpenChange(next);
  };

  const insert = (prompt: SavedPromptView): void => {
    if (!sessionId || !onInsert) return;
    onInsert(prompt.text);
    changeOpen(false);
  };

  const runMutation = async (mutation: () => Promise<{ error: string } | undefined>): Promise<void> => {
    setBusy(true);
    setError('');
    const failure = await mutation();
    if (failure) {
      setBusy(false);
      setError(failure.error);
      return;
    }
    await onReload();
    setBusy(false);
    setDraft(undefined);
    setConfirmation(undefined);
  };

  const saveDraft = (): void => {
    if (!draft) return;
    const name = draft.name.trim();
    const replacesAnother = prompts.some((prompt) => prompt.name === name && prompt.name !== draft.original);
    if (replacesAnother) {
      setConfirmation({ kind: 'replace', name });
      return;
    }
    void runMutation(() =>
      commitDraft(
        draft,
        {
          save: (nextName, text) => saveSavedPrompt(nextName, text, sessionId),
          remove: (previousName) => deleteSavedPrompt(previousName, sessionId),
        },
        t,
      ),
    );
  };

  const title =
    confirmation?.kind === 'remove'
      ? t('prompts.ui.removePrompt', 'Remove prompt')
      : confirmation?.kind === 'replace'
        ? t('prompts.ui.replacePrompt', 'Replace prompt')
        : draft
          ? draft.original === ''
            ? t('prompts.ui.newPrompt', 'New prompt')
            : t('prompts.ui.editPrompt', 'Edit prompt')
          : t('prompts.ui.prompts', 'Prompts');
  const description = confirmation
    ? t('prompts.ui.manageYourSavedPromptLibrary', 'Manage your saved prompt library')
    : draft
      ? draft.original === ''
        ? t('prompts.ui.saveAMessageYouSendOften', 'Save a message you send often')
        : t('prompts.ui.makeThisPromptWorkYourWay', 'Make this prompt work your way')
      : t('prompts.ui.chooseAPromptToAddItToYourMessage', 'Choose a prompt to add it to your message');

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent
        data-testid="prompts-dialog"
        onOpenAutoFocus={(event) => {
          if (!initialDraft) event.preventDefault();
        }}
        aria-describedby="prompts-dialog-description"
      >
        <DialogHeader
          dismissible
          closeLabel={t('prompts.ui.closePrompts', 'Close prompts')}
          className="px-6 py-4 sm:px-6"
        >
          <div className="min-w-0">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription id="prompts-dialog-description">{description}</DialogDescription>
          </div>
        </DialogHeader>

        <DialogBody className="px-6 py-6 sm:px-6 sm:py-6">
          {error === '' ? null : draft || confirmation ? (
            <span className="text-sm text-po-red" data-testid="prompts-error">
              {error}
            </span>
          ) : null}

          {confirmation?.kind === 'remove' ? (
            <div className="flex flex-col gap-4" data-testid="prompts-remove-confirmation">
              <p className="text-base leading-relaxed text-po-dim">
                {t('prompts.ui.removeLabel', 'Remove')}{' '}
                <strong className="text-po-hi">/{confirmation.prompt.name}</strong>
                {t('prompts.ui.thisCannotBeUndone', '? This cannot be undone.')}
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="md" disabled={busy} onClick={() => setConfirmation(undefined)}>
                  {t('prompts.ui.cancel', 'Cancel')}
                </Button>
                <Button
                  variant="danger"
                  size="md"
                  data-testid="prompts-remove-confirm"
                  disabled={busy}
                  onClick={() => void runMutation(() => deleteSavedPrompt(confirmation.prompt.name, sessionId))}
                >
                  {busy ? t('prompts.ui.removing', 'Removing…') : t('prompts.ui.removePrompt', 'Remove prompt')}
                </Button>
              </div>
            </div>
          ) : confirmation?.kind === 'replace' && draft ? (
            <div className="flex flex-col gap-4" data-testid="prompts-replace-confirmation">
              <p className="text-base leading-relaxed text-po-dim">
                <strong className="text-po-hi">/{confirmation.name}</strong>{' '}
                {t(
                  'prompts.ui.alreadyExistsReplaceItsTextWithThisDraft',
                  'already exists. Replace its text with this draft?',
                )}
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="md" disabled={busy} onClick={() => setConfirmation(undefined)}>
                  {t('prompts.ui.goBack', 'Go back')}
                </Button>
                <Button
                  variant="danger"
                  size="md"
                  data-testid="prompts-replace-confirm"
                  disabled={busy}
                  onClick={() =>
                    void runMutation(() =>
                      commitDraft(
                        draft,
                        {
                          save: (name, text) => saveSavedPrompt(name, text, sessionId),
                          remove: (name) => deleteSavedPrompt(name, sessionId),
                        },
                        t,
                      ),
                    )
                  }
                >
                  {busy ? t('prompts.ui.replacing', 'Replacing…') : t('prompts.ui.replacePrompt', 'Replace prompt')}
                </Button>
              </div>
            </div>
          ) : draft ? (
            <PromptEditor
              draft={draft}
              busy={busy}
              onChange={setDraft}
              onSave={saveDraft}
              onCancel={() => setDraft(undefined)}
            />
          ) : (
            <PromptPickerList
              prompts={prompts}
              filter={filter}
              loading={loading}
              busy={busy}
              error={error || loadError}
              onFilterChange={setFilter}
              onInsert={insert}
              insertDisabled={!sessionId || !onInsert}
              onEdit={(prompt) => setDraft(draftOf(prompt))}
              onDelete={(prompt) => setConfirmation({ kind: 'remove', prompt })}
              onRetry={() => void onReload()}
            />
          )}
        </DialogBody>

        {draft || confirmation ? null : (
          <DialogFooter variant="bar" className="px-6 py-4 sm:px-6 sm:py-4">
            <span className="text-sm text-po-dim">
              {prompts.length === 0
                ? t('prompts.ui.buildYourReusableLibrary', 'Build your reusable library')
                : t('prompts.ui.saved', '{value1} saved', { value1: String(prompts.length) })}
            </span>
            <Button
              variant="outline"
              size="sm"
              data-testid="prompts-new"
              disabled={busy}
              onClick={() => setDraft(EMPTY_DRAFT)}
            >
              {t('prompts.ui.newPrompt', 'New prompt')}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
