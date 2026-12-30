import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSessionOption } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dot,
  EmptyState,
  MessageIcon,
  PickerList,
  SendIcon,
  Textarea,
} from '@agimon-ai/po-web-components';

/** Running is Po at work (jade); waiting is a gentle ask of the person (rose). */
const TONE = { running: 'green', waiting: 'magenta', idle: 'neutral' } as const;

export interface SendToSessionDialogProps {
  open: boolean;
  sessions: readonly WebPluginSessionOption[];
  to: string | undefined;
  text: string;
  error: string;
  sending: boolean;
  onPick: (to: string) => void;
  onTextChange: (text: string) => void;
  onCancel: () => void;
  onSend: () => void;
}

/**
 * The "Send to session" dialog, drawn from the approved SessionMessagingDesign story.
 *
 * DESIGN PATTERNS:
 * - Controlled: the overlay host owns the text, pick and error, so a refusal
 *   keeps what the person wrote.
 * - One jade primary action; red only for a real refusal.
 */
export function SendToSessionDialog({
  open,
  sessions,
  to,
  text,
  error,
  sending,
  onPick,
  onTextChange,
  onCancel,
  onSend,
}: SendToSessionDialogProps) {
  const t = useT();
  const target = sessions.find((session) => session.id === to);
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onCancel())}>
      <DialogContent width="md" data-testid="send-to-session-dialog">
        <DialogHeader>
          <DialogTitle>{t('session.ui.sendToSession', 'Send to session')}</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <DialogDescription>
            {t(
              'session.ui.sendImmediatelyDescription',
              'It reaches that session right away, in its current turn, as a message from you.',
            )}
          </DialogDescription>
          {sessions.length === 0 ? (
            <EmptyState
              size="compact"
              icon={<MessageIcon />}
              title={t('session.ui.noOtherSessionRunning', 'No other session is running')}
              description={t('session.ui.openThenSend', 'Open one, then send.')}
            />
          ) : (
            <PickerList
              label={t('session.ui.sessions', 'Sessions')}
              items={sessions.map((session) => ({
                value: session.id,
                title: session.name,
                subtitle: session.detail,
                lead: <Dot tone={TONE[session.state]} size="md" />,
              }))}
              value={to === undefined ? [] : [to]}
              filterable
              filterPlaceholder={t('session.ui.searchSessions', 'Search sessions')}
              onSelect={onPick}
              className="max-h-56 rounded-md border border-po-border"
            />
          )}
          <Textarea
            aria-label={t('session.ui.message', 'Message')}
            rows={3}
            value={text}
            data-testid="send-to-session-text"
            onChange={(event) => onTextChange(event.currentTarget.value)}
          />
          {error === '' ? null : (
            <p role="alert" className="text-sm text-po-red">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" size="md" onClick={onCancel}>
              {t('session.ui.cancel', 'Cancel')}
            </Button>
            <Button
              variant="primary"
              size="md"
              className="gap-1.5"
              data-testid="send-to-session-send"
              disabled={target === undefined || text.trim() === '' || sending}
              onClick={onSend}
            >
              <SendIcon aria-hidden className="size-3.5" />
              {target === undefined
                ? t('session.ui.send', 'Send')
                : t('session.ui.sendToName', 'Send to {name}', { name: target.name })}
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
