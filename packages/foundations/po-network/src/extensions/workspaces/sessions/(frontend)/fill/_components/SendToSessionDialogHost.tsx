import type { WebPluginSessionOption, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';

import { sendToSession, subscribeSendToSessionRequest } from '../../_lib/sendToSessionRequest';
import { SendToSessionDialog } from './SendToSessionDialog';

/**
 * The send dialog's state. It fills an overlay, which stays mounted for the
 * page, because the '+' row that opens it unmounts when the menu closes.
 *
 * AVOID:
 * - Rendering anything while closed. This sits over the whole cockpit.
 */
export function SendToSessionDialogHost({ sessionId, listSessions, appendComposerDraft }: WebPluginSlotProps) {
  const [open, setOpen] = useState(false);
  const [sessions, setSessions] = useState<readonly WebPluginSessionOption[]>([]);
  const [to, setTo] = useState<string | undefined>(undefined);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(
    () =>
      subscribeSendToSessionRequest((request) => {
        setSessions(listSessions?.() ?? []);
        setTo(undefined);
        setText(request.text);
        setError('');
        setOpen(true);
      }),
    [listSessions],
  );

  if (!open || sessionId === null) return null;

  const cancel = (): void => {
    if (sending) return;
    // The text came out of the composer; a cancel puts it back.
    appendComposerDraft(text);
    setOpen(false);
  };

  const send = async (): Promise<void> => {
    if (to === undefined) return;
    setSending(true);
    const refusal = await sendToSession({ from: sessionId, to, text: text.trim() });
    setSending(false);
    if (refusal === undefined) setOpen(false);
    else setError(refusal);
  };

  return (
    <SendToSessionDialog
      open
      sessions={sessions}
      to={to}
      text={text}
      error={error}
      sending={sending}
      onPick={setTo}
      onTextChange={setText}
      onCancel={cancel}
      onSend={() => void send()}
    />
  );
}
