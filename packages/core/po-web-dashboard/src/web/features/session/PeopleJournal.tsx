import { useT } from '@agimon-ai/po-core/web';
import { Button, LockIcon } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { type Collaboration, currentRoom, deliverRoom, type PeopleEvent } from '../../stores/collaborationStore';
import { participantSubject, useNamedSender } from './useNamedSender';

export function PeopleJournal({ room }: { room: Collaboration }) {
  return (
    <section className="mx-auto max-w-2xl space-y-6">
      {room.events.map((event) => (
        <PeopleMessage key={event.eventId} room={room} event={event} />
      ))}
    </section>
  );
}
export function PeopleMessage({ room, event }: { room: Collaboration; event: PeopleEvent }) {
  const t = useT();
  const own = event.actorId === room.actorId;
  const subject = participantSubject(event.actorId);
  const sender = useNamedSender(room.sessionId, own || !subject ? undefined : { kind: 'human', id: subject, name: '' });
  const [share, setShare] = useState<'private' | 'preview' | 'sending' | 'shared'>('private');
  const [error, setError] = useState(false);
  async function download(attachmentId: string) {
    try {
      const { base64, fileName } = await room.data.readHumanAttachment({ attachmentId });
      if (currentRoom(room.sessionId)?.refresh !== room.refresh) return;
      const a = document.createElement('a');
      a.download = fileName;
      a.href = 'data:application/octet-stream;base64,' + base64;
      a.click();
    } catch {
      setError(true);
    }
  }
  const canShare = own && room.canInteract && room.state === 'on';
  return (
    <article className="flex flex-col items-start gap-2 data-[own=true]:items-end" data-own={own}>
      <strong>
        {own
          ? t('webDashboard.session.you', 'You')
          : sender?.name || subject || t('webDashboard.session.hostOwner', 'Host owner')}
      </strong>
      <div className="max-w-full space-y-2 sm:max-w-lg rounded-xl border border-po-border bg-po-panel px-4 py-3">
        <p className="flex items-center gap-2 font-medium">
          <LockIcon className="size-4" />
          {t('webDashboard.session.hiddenFromAssistants', 'People only · Hidden from assistants')}
        </p>
        <p className="text-lg leading-relaxed break-words whitespace-pre-wrap">{event.body}</p>
        {event.attachmentIds.map((id, i) => (
          <Button key={id} variant="outline" onClick={() => void download(id)}>
            {t('webDashboard.session.downloadPrivate', 'Download attachment {n}', { n: String(i + 1) })}
          </Button>
        ))}
      </div>
      {canShare && share === 'private' && (
        <Button variant="ghost" onClick={() => setShare('preview')}>
          {t('webDashboard.session.shareAssistant', 'Share with assistant')}
        </Button>
      )}
      {canShare && share !== 'private' && (
        <aside className="space-y-3 border-t border-po-border py-4" aria-live="polite">
          <h3 className="font-semibold">
            {share === 'shared'
              ? t('webDashboard.session.sharedAssistant', 'You · Shared with assistant')
              : t('webDashboard.session.previewShare', 'Share a copy with the assistant?')}
          </h3>
          <p className="text-lg break-words whitespace-pre-wrap">
            {event.body.replaceAll(/@session:/gi, '@session :')}
          </p>
          {share !== 'shared' && (
            <>
              <p>
                {t(
                  'webDashboard.session.shareDisclosure',
                  'The assistant can use this copy in future replies. Session references become plain text. Attachments stay private. No access is granted.',
                )}
              </p>
              <Button
                variant="primary"
                disabled={share === 'sending'}
                onClick={async () => {
                  setShare('sending');
                  const accepted = await deliverRoom(room, { kind: 'share', event }).catch(() => false);
                  setShare(accepted ? 'shared' : 'private');
                  setError(!accepted);
                }}
              >
                {t('webDashboard.session.shareCopy', 'Share copy')}
              </Button>
              <Button variant="ghost" disabled={share === 'sending'} onClick={() => setShare('private')}>
                {t('webDashboard.session.cancel', 'Cancel')}
              </Button>
            </>
          )}
        </aside>
      )}
      {error && (
        <p role="status">
          {t(
            'webDashboard.session.privateActionFailure',
            'Could not confirm this action. Check the conversation before retrying.',
          )}
        </p>
      )}
    </article>
  );
}
