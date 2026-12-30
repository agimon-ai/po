import { useT } from '@agimon-ai/po-core/web';
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { TimelineEntry } from '../../lib/sessionModel';
import { currentRoom, useRoom } from '../../stores/collaborationStore';
import { useHostInventory } from '../../stores/dashboardStateStore';
import { lookupMessage, messageFocus } from '../../stores/messageFocus';
import { useSessionLiveStatus } from '../../stores/sessionLiveStatusStore';
import {
  requestOlderHistory,
  retryHistory,
  useHasOlderHistory,
  useHistoryEdge,
  useLoadingOlderHistory,
} from '../../stores/sessionStore';
import { PeopleMessage } from './PeopleJournal';

export function MessageLanding({
  target,
  entries,
}: {
  target: NonNullable<typeof messageFocus.state>;
  entries: readonly TimelineEntry[];
}) {
  const t = useT();
  const { sessionId, eventId } = target;
  const room = useRoom(sessionId);
  const live = useSessionLiveStatus(sessionId);
  const inventory = useHostInventory();
  const revoked = live?.authorization === 'denied' || live?.authGeneration !== target.generation;
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ room: typeof room; match: Awaited<ReturnType<typeof lookupMessage>> }>();
  const older = useHasOlderHistory(sessionId);
  const loading = useLoadingOlderHistory(sessionId);
  const edge = useHistoryEdge(sessionId, 'older');
  const [failed, fail] = useState(false);
  const match =
    room &&
    result?.room?.refresh === room.refresh &&
    result.room.audienceRevision === room.audienceRevision &&
    result.room.actorId === room.actorId
      ? result.match
      : undefined;
  const entryId = match && 'entryId' in match ? match.entryId : undefined;
  const entry = entryId ? entries.find((e) => e.id === entryId && e.kind === 'user') : undefined;
  const binding = room?.refresh;
  const actor = room?.actorId;
  const revision = room?.audienceRevision;
  useEffect(() => {
    fail(false);
    setResult(undefined);
    const admitted = currentRoom(sessionId);
    if (revoked || !admitted) return;
    let stopped = false;
    const current = () => !stopped && messageFocus.state === target && currentRoom(sessionId)?.refresh === binding;
    void lookupMessage(admitted.journal, eventId, current)
      .catch(() => undefined)
      .then((found) => {
        if (!current()) return;
        if (!found) fail(true);
        else setResult({ room: admitted, match: found });
      });
    return () => {
      stopped = true;
    };
  }, [sessionId, eventId, target, binding, actor, revision, attempt, revoked]);
  useEffect(() => {
    if (revoked || !entryId || entry || loading || failed) return;
    if (!older || edge.offline || edge.error || !requestOlderHistory(sessionId)) fail(true);
  }, [revoked, sessionId, entryId, entry, loading, failed, older, edge, entries]);
  const unavailable = failed || (!room && live?.connection === 'offline');
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) messageFocus.setState(() => null);
      }}
    >
      <DialogContent aria-describedby={undefined}>
        <DialogHeader dismissible closeLabel={t('webDashboard.session.close', 'Close')}>
          <DialogTitle>{t('webDashboard.home.message', 'Message')}</DialogTitle>
        </DialogHeader>
        <div className="max-h-[60dvh] overflow-y-auto p-4">
          {revoked ? (
            <p role="alert">{t('webDashboard.home.lostAccess', 'You no longer have access to this session.')}</p>
          ) : room && match && 'event' in match ? (
            <PeopleMessage room={room} event={match.event} />
          ) : entry?.kind === 'user' ? (
            <p className="break-words whitespace-pre-wrap">{entry.text}</p>
          ) : unavailable ? (
            <>
              <p role="status">{t('webDashboard.home.messageUnavailable', 'Could not load this message.')}</p>
              <Button
                variant="outline"
                onClick={() => {
                  if (edge.error) retryHistory(sessionId, 'older');
                  if (room) void room.refresh();
                  else inventory?.retry();
                  retry((n) => n + 1);
                }}
              >
                {t('webDashboard.common.retry', 'Retry')}
              </Button>
            </>
          ) : (
            <p role="status">{t('webDashboard.home.findingMessage', 'Finding message…')}</p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
