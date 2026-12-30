import { useEffect, useState } from 'react';

import { loadParticipantName } from '../../lib/sessionAsset';
import type { InputSender } from '../../lib/sessionModel';

/** Node members carry [issuer, subject]; participant lookups are scoped to the session host. */
export function participantSubject(actorId: string) {
  if (actorId === 'host:owner') return undefined;
  if (!actorId.startsWith('[')) return actorId;
  try {
    const pair: unknown = JSON.parse(actorId);
    if (Array.isArray(pair) && pair.length === 2 && typeof pair[1] === 'string') return pair[1] as string;
  } catch {
    return undefined;
  }
  return undefined;
}
/** A hosted human input is journalled with its sender's id alone; the name is read live and never stored. */
export function useNamedSender(sessionId: string | null, sender: InputSender | undefined): InputSender | undefined {
  const lookup = sessionId && sender?.kind === 'human' && !sender.name && sender.id ? sender.id : undefined;
  const [found, setFound] = useState<{ id: string; name: string }>();
  useEffect(() => {
    if (!sessionId || !lookup) return;
    let live = true;
    // An unavailable name keeps the unnamed label.
    void loadParticipantName(sessionId, lookup)
      .catch(() => null)
      .then((name) => {
        if (live && name) setFound({ id: lookup, name });
      });
    return () => {
      live = false;
    };
  }, [sessionId, lookup]);
  return sender && found && found.id === lookup ? { ...sender, name: found.name } : sender;
}
