import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  handleOptionListKey,
  Kbd,
  OptionList,
  optionListHint,
  MessageIcon,
  Panel,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { focusPrompt } from '../../lib/promptFocus';
import { useRoom } from '../../stores/collaborationStore';
import { useDialogDraft, updateDialogDraft } from '../../stores/dialogDraftStore';
import { menuStore } from '../../stores/menuStore';
import { sessionsStore, useActiveSessionMeta } from '../../stores/sessionsStore';
import { answerDialogConfirm, answerDialogValue, cancelDialog, useActiveSession } from '../../stores/sessionStore';
import { useToolPrompt } from '../../stores/useToolPrompt';
import { PeopleDock } from '../session/PeopleDock';

/**
 * Renders the extension UI sub-protocol as a modal.
 *
 * The agent blocks on this answer, so the surface is modal and always offers a
 * way out: an unanswered request would strand the run. A select the user asked
 * for from the selection bar is that bar's popover instead (the claim is
 * settled when the frame arrives, see stores/menuStore.ts), and a request a
 * running tool owns is that tool's composer prompt, so this overlay leaves
 * both alone. A prompt that gives its request back is claimed by nobody, and
 * the modal opens after all rather than leaving the run with no answer.
 */
export function DialogOverlay() {
  const t = useT();
  const dialog = useActiveSession((state) => state.dialog);
  const claimed = useStore(menuStore, (state) => state.claimed);
  const prompt = useToolPrompt();
  const sessionId = useStore(sessionsStore, (state) => state.activeId);
  const meta = useActiveSessionMeta();
  const canInteract = meta?.canInteract === true;
  const room = useRoom(sessionId);
  const { value, cursor } = useDialogDraft(sessionId, dialog);
  const setValue = (next: string): void => updateDialogDraft(sessionId, dialog, { value: next });
  const setCursor = (next: number): void => updateDialogDraft(sessionId, dialog, { cursor: next });

  if (!dialog || !canInteract) return null;
  if (dialog.method === 'select' && claimed !== null && claimed.dialogId === dialog.id) return null;
  if (prompt !== null && prompt.dialog.id === dialog.id) return null;

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) cancelDialog(dialog.id);
      }}
    >
      <DialogContent
        width="lg"
        data-testid="dialog"
        data-dialog-method={dialog.method}
        aria-describedby={undefined}
        // The dialog content is what the overlay focuses, so the option
        // keyboard is handled here rather than on the list itself.
        onKeyDown={(event) => {
          if (dialog.method !== 'select') return;
          handleOptionListKey(event, {
            options: dialog.options,
            cursor,
            onCursorChange: setCursor,
            onSelect: (option) => answerDialogValue(dialog.id, option),
          });
        }}
        // The agent pushed this dialog; nothing on the page opened it, so the
        // keyboard goes back to the composer rather than to the body.
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focusPrompt();
        }}
      >
        {/* Neutral like any panel: rose stays a small mark that this is the agent asking, never the whole frame. */}
        <DialogHeader className="px-5 py-4 sm:px-5">
          <DialogTitle data-testid="dialog-title" className="flex min-w-0 items-center gap-2.5 text-lg">
            <MessageIcon aria-hidden className="size-4 shrink-0 text-po-magenta" />
            <span className="truncate">{dialog.title}</span>
          </DialogTitle>
          <span className="shrink-0 text-sm text-po-dim">
            {t('webDashboard.dialog.method', 'extension · {method}', { method: dialog.method })}
          </span>
        </DialogHeader>

        <DialogBody className="gap-4 px-5 py-5 sm:px-5 sm:py-5">
          {dialog.message && dialog.method === 'select' ? (
            <Panel data-testid="dialog-command" className="bg-po-deep px-3 py-2.5">
              <div className="flex gap-2">
                <span className="text-sm text-po-green">$</span>
                <pre
                  data-testid="dialog-message"
                  className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-po-hi"
                >
                  {dialog.message}
                </pre>
              </div>
            </Panel>
          ) : dialog.message ? (
            <p data-testid="dialog-message" className="text-base leading-relaxed text-po-text">
              {dialog.message}
            </p>
          ) : null}

          {dialog.method === 'select' ? (
            <OptionList
              options={dialog.options}
              cursor={cursor}
              onCursorChange={setCursor}
              testIdPrefix="dialog-option"
              onSelect={(option) => answerDialogValue(dialog.id, option)}
            />
          ) : null}

          {dialog.method === 'input' || dialog.method === 'editor' ? (
            <Textarea
              data-testid="dialog-input"
              value={value}
              autoFocus
              rows={dialog.method === 'editor' ? 5 : 1}
              placeholder={dialog.placeholder}
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && dialog.method === 'input') {
                  event.preventDefault();
                  answerDialogValue(dialog.id, value);
                }
              }}
            />
          ) : null}
        </DialogBody>

        <DialogFooter variant="bar" className="gap-3 px-5 py-3 sm:px-5 sm:py-3">
          <span
            data-testid="dialog-hints"
            className="w-full text-sm text-po-dim sm:flex sm:w-auto sm:items-center sm:gap-1.5"
          >
            {dialog.method === 'select'
              ? optionListHint(dialog.options.length)
              : dialog.method === 'editor'
                ? t('webDashboard.dialog.submitSaves', 'submit saves')
                : t('webDashboard.dialog.enterConfirm', 'enter confirm')}{' '}
            · <Kbd>esc</Kbd> {t('webDashboard.dialog.escCancels', 'cancels and tells the agent')}
          </span>
          <div className="ml-auto flex items-center gap-2">
            <Button variant="ghost" size="sm" data-testid="dialog-cancel" onClick={() => cancelDialog(dialog.id)}>
              {t('webDashboard.common.cancel', 'Cancel')}
            </Button>
            {dialog.method === 'confirm' ? (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  data-testid="dialog-deny"
                  onClick={() => answerDialogConfirm(dialog.id, false)}
                >
                  {t('webDashboard.common.no', 'No')}
                </Button>
                <Button
                  variant="success"
                  size="sm"
                  data-testid="dialog-confirm"
                  onClick={() => answerDialogConfirm(dialog.id, true)}
                >
                  {t('webDashboard.common.yes', 'Yes')}
                </Button>
              </>
            ) : null}
            {dialog.method === 'input' || dialog.method === 'editor' ? (
              <Button
                variant="primary"
                size="sm"
                data-testid="dialog-submit"
                onClick={() => answerDialogValue(dialog.id, value)}
              >
                {t('webDashboard.common.submit', 'Submit')}
              </Button>
            ) : null}
          </div>
        </DialogFooter>
        {room?.canInteract && meta?.attach === 'attached' && (
          <PeopleDock key={JSON.stringify([sessionId, room.actorId])} room={room} locked />
        )}
      </DialogContent>
    </Dialog>
  );
}
