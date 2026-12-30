import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { SessionConsultRef } from '@agimon-ai/po-core/sessionProtocol';
import { PO_CLOUD_HOST_ID } from '@agimon-ai/po-core/web';
import { Button, Input, Textarea } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { splitHostId } from '../../lib/hostIdentity';
import { type Collaboration, currentRoom } from '../../stores/collaborationStore';
import { createComposerRequestId } from '../../stores/composerPersistence';

type Authority = Pick<Collaboration, 'node' | 'canInteract' | 'canOwnSession' | 'state' | 'consult'>;
export function profileAccess(id: string | null, room?: Authority) {
  const cloud = (id && splitHostId(id)?.hostId === PO_CLOUD_HOST_ID) || room?.node === false;
  const ready = !!id && !cloud && room?.node === true && room.canInteract && room.state === 'on';
  return { cloud, handoff: ready && room.canOwnSession, consult: ready && !!room.consult };
}

type Key = Parameters<SessionConsultRef['lookupConsultReceipt']>[0];
type Receipt = Awaited<ReturnType<SessionConsultRef['lookupConsultReceipt']>>;
type Question = { targetProfileId: string; targetProfileVersion: string; message: string };
function consultRequest(
  room: Pick<Collaboration, 'localId' | 'audienceRevision' | 'participationRevision'>,
  key: Key,
  question: Question,
) {
  const { localId, audienceRevision, participationRevision } = room;
  const { targetProfileId, targetProfileVersion, message } = question;
  // Question only. Never source context from the composer, journal or mixed transcript.
  const assistantTurnIds: string[] = [];
  const payloadDigest = sha256(
    JSON.stringify([
      localId,
      key.clientRequestId,
      key.expiresAt,
      audienceRevision,
      participationRevision,
      'consult',
      targetProfileId,
      targetProfileVersion,
      message,
      assistantTurnIds,
    ]),
  );
  return {
    clientRequestId: key.clientRequestId,
    expiresAt: key.expiresAt,
    audienceRevision,
    participationRevision,
    targetProfileId,
    targetProfileVersion,
    message,
    assistantTurnIds,
    payloadDigest,
  };
}

const statusText = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed · See the tagged answer in the transcript.',
  cancelled: 'Cancelled · No reply published.',
  interrupted: 'Interrupted · No partial reply published.',
  failed: 'Failed · No reply published.',
  not_seen: 'Receipt checked · No consult found.',
  expired: 'Receipt expired · Check the transcript before asking again.',
};

// Persist only the receipt key, not the question, profile or any partial answer.
function restore(scope: string): Key | undefined {
  try {
    const key = JSON.parse(window.sessionStorage.getItem(scope) ?? 'null');
    if (typeof key?.clientRequestId === 'string' && Number.isSafeInteger(key.expiresAt))
      return { clientRequestId: key.clientRequestId, expiresAt: key.expiresAt };
  } catch {
    /* Storage may be unavailable. Refuse new submissions without recovery. */
  }
  return undefined;
}

export function ConsultPanel({ room }: { room: Collaboration }) {
  const scope = 'po.consult.' + sha256(JSON.stringify([room.sessionId, room.actorId]));
  const [key, setKey] = useState(() => restore(scope));
  const [receipt, setReceipt] = useState<Receipt>();
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [question, setQuestion] = useState<Question>();
  const [target, setTarget] = useState('');
  const [version, setVersion] = useState('');
  const [message, setMessage] = useState('');
  const running = receipt?.status === 'queued' || receipt?.status === 'running';
  const needsCheck =
    !receipt || running || (!checked && (receipt.status === 'interrupted' || receipt.status === 'failed'));
  async function act(action: 'ask' | 'check' | 'cancel') {
    const ref = room.consult;
    if (busy || !ref || !profileAccess(room.sessionId, room).consult || currentRoom(room.sessionId) !== room) return;
    setBusy(true);
    setChecked(false);
    setUnavailable(false);
    try {
      if (action === 'ask' && !key && question) {
        const next = { clientRequestId: createComposerRequestId(), expiresAt: Date.now() + 3600000 };
        window.sessionStorage.setItem(scope, JSON.stringify(next));
        setKey(next);
        setReceipt(await ref.consultProfileOnce(consultRequest(room, next, question)));
      } else if (action === 'check' && key) {
        setReceipt(await ref.lookupConsultReceipt(key));
        setChecked(true);
      } else if (action === 'cancel' && running && receipt && 'operationId' in receipt)
        setReceipt(await ref.cancelConsult({ operationId: receipt.operationId }));
    } catch {
      setReceipt(undefined);
      setUnavailable(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="space-y-3 border-t border-po-border-soft px-5 py-3">
      <summary className="cursor-pointer font-semibold">
        {key ? 'Consult recovery' : 'Consult another assistant once'}
      </summary>
      {question && (
        <>
          <strong className="break-words text-po-green">
            [Consult: {question.targetProfileId} · {question.targetProfileVersion}]
          </strong>
          <p className="whitespace-pre-wrap break-words rounded-lg bg-po-tint-green p-4">{question.message}</p>
        </>
      )}
      <p className="text-sm text-po-dim">
        Your default assistant stays the same and never receives this question as a fallback. Partial replies stay
        private.
      </p>
      {unavailable && (
        <p role="alert">
          Unavailable ·{' '}
          {key ? 'Check the receipt before trying again.' : 'Allow session storage to keep a recovery receipt.'}
        </p>
      )}
      {key ? (
        <div className="space-y-2">
          <output>
            {busy ? 'Checking consult…' : receipt ? statusText[receipt.status] : 'Status unknown · Check the receipt.'}
          </output>
          <div className="flex flex-wrap gap-2">
            {needsCheck && (
              <Button type="button" disabled={busy} onClick={() => void act('check')}>
                Check receipt
              </Button>
            )}
            {running && (
              <Button type="button" variant="ghost" disabled={busy} onClick={() => void act('cancel')}>
                Cancel consult
              </Button>
            )}
            {!needsCheck && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  try {
                    window.sessionStorage.removeItem(scope);
                  } catch {
                    setUnavailable(true);
                    return;
                  }
                  setUnavailable(false);
                  setKey(undefined);
                  setReceipt(undefined);
                  setQuestion(undefined);
                  setMessage('');
                }}
              >
                New question
              </Button>
            )}
          </div>
        </div>
      ) : question ? (
        <>
          <dl className="space-y-2">
            <dt className="font-semibold">One turn only</dt>
            <dd>Only this question. No earlier turns, People-only notes or attachments.</dd>
            <dt className="font-semibold">Read-only access</dt>
            <dd>No tools or memory writes.</dd>
            <dt className="font-semibold">Shared answer</dt>
            <dd>The completed answer joins the transcript for everyone in this session and future turns.</dd>
          </dl>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setQuestion(undefined)}>
            Edit
          </Button>
          <Button type="button" variant="primary" disabled={busy} onClick={() => void act('ask')}>
            Ask {question.targetProfileId} once
          </Button>
        </>
      ) : (
        <>
          <label className="block">
            Profile ID
            <Input className="w-full" maxLength={256} value={target} onChange={(e) => setTarget(e.target.value)} />
          </label>
          <label className="block">
            Profile version
            <Input className="w-full" maxLength={256} value={version} onChange={(e) => setVersion(e.target.value)} />
          </label>
          <label className="block">
            Question
            <Textarea
              className="w-full"
              maxLength={16384}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
          </label>
          <Button
            type="button"
            disabled={!target.trim() || !version.trim() || !message.trim()}
            onClick={() =>
              setQuestion({
                targetProfileId: target.trim(),
                targetProfileVersion: version.trim(),
                message: message.trim(),
              })
            }
          >
            Preview consult
          </Button>
        </>
      )}
    </details>
  );
}
