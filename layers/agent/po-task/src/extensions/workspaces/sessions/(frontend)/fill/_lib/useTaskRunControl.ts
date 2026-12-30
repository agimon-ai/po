import type { SessionFrameSender, t as Translate } from '@agimon-ai/po-core/web';
import { useState } from 'react';

import type { WebTask } from '../../../../../../types/webTasks';
import { isDelegationActive, requestTaskMessage } from '../../channel/_lib/tasksModel';
import type { RunTarget, SubagentRunControl } from './subagentRunControl';

/** A message and a confirmation each retain the execution the person saw, not a live identity lookup. */
export function useTaskRunControl({
  t,
  sessionId,
  task,
  initialMode,
  canMessage,
  controlAllowed,
  runControl,
  initialConfirmation,
  initialRunNote,
  send,
  onClose,
}: {
  t: typeof Translate;
  sessionId: string;
  task: WebTask;
  initialMode: string;
  canMessage: boolean;
  controlAllowed: boolean;
  runControl?: SubagentRunControl;
  initialConfirmation?: RunTarget;
  initialRunNote?: string;
  send: SessionFrameSender;
  onClose: () => void;
}) {
  const agent = task.delegation?.agent;
  const [message, setMessage] = useState('');
  const [runNote, setRunNote] = useState<string | undefined>(initialRunNote);
  const [runBusy, setRunBusy] = useState(false);
  const canSend = Boolean(canMessage && agent && message.trim());
  const v2 = runControl?.version === 2 ? runControl : undefined;
  const lookup = { sessionId, identity: task.delegation?.identity, runId: task.delegation?.runId };
  const target = v2?.resolveTarget(lookup);
  const [confirmation, confirm] = useState<RunTarget | undefined>(initialConfirmation);
  const [recipient, setRecipient] = useState(initialMode === 'message' ? target : undefined);
  const [held, hold] = useState<string>();
  const [legacy, setLegacy] = useState(initialMode === 'message' && runControl?.version === 1);
  const canStop = controlAllowed && isDelegationActive(task) && !!(target || confirmation);
  const changed = t('task.ui.control.changed', 'This run is unavailable or has changed.');
  const unknown = t('task.ui.control.unknown', 'Delivery is unconfirmed. Check the run before sending again.');
  const valid = (saved: RunTarget) =>
    controlAllowed &&
    isDelegationActive(task) &&
    sessionId === saved.sessionId &&
    v2?.resolveTarget(lookup)?.runId === saved.runId;
  const submitMessage = (event?: { preventDefault(): void }): void => {
    event?.preventDefault();
    if (!canSend || !agent || !controlAllowed || runBusy || held) return;
    if (legacy && runControl?.version === 1) {
      requestTaskMessage(send, sessionId, task.id, agent, message);
      onClose();
      return;
    }
    if (!recipient || !v2 || !valid(recipient)) {
      setRunNote(changed);
      return;
    }
    setRunBusy(true);
    const uncertain = (note: string) => {
      hold(message);
      setMessage('');
      setRunNote(note);
    };
    void v2
      .steerWithOutcome({ ...recipient, message: message.trim(), canInteract: () => valid(recipient) })
      .then(
        (result) => {
          if (result.status === 'delivered') {
            onClose();
            return;
          }
          if (result.status === 'unconfirmed') {
            uncertain(result.notice);
            return;
          }
          if (result.status === 'resumed-on-legacy-server') {
            setMessage('');
            setRunNote(result.notice);
            return;
          }
          setRunNote('error' in result ? result.error : result.reason);
        },
        () => uncertain(unknown),
      )
      .finally(() => setRunBusy(false));
  };
  const submitStop = () => {
    if (!canStop || runBusy) return;
    if (!confirmation) {
      confirm(target);
      return;
    }
    confirm(undefined);
    if (!v2 || !valid(confirmation)) {
      setRunNote(changed);
      return;
    }
    setRunBusy(true);
    void v2
      .stopWithOutcome({ ...confirmation, canInteract: () => valid(confirmation) })
      .then(
        (result) => {
          if (result.status === 'refused') setRunNote(result.error);
          else if (result.status === 'uncertain') setRunNote(result.notice);
          else if (result.status === 'observedTerminal')
            setRunNote(t('task.ui.thisRunHasAlreadyFinished', 'This run has already finished.'));
          else setRunNote(t('task.ui.control.submitted', 'Stop requested. Waiting for the run status.'));
        },
        () => setRunNote(t('task.ui.control.stopUnknown', 'Stop is unconfirmed. Check the run status.')),
      )
      .finally(() => setRunBusy(false));
  };
  const ask = t('task.ui.control.ask', 'Ask main session about this task');

  return {
    message,
    setMessage,
    runNote,
    setRunNote,
    runBusy,
    canSend,
    confirmation,
    confirm,
    canStop,
    recipient,
    setRecipient,
    target,
    held,
    hold,
    legacy,
    setLegacy,
    changed,
    submitMessage,
    submitStop,
    ask,
  };
}
