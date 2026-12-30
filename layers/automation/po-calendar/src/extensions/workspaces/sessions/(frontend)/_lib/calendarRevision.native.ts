import { hostRevisionTopic, hubRevision, subscribeHubRevision } from '@agimon-ai/po-core/native';
import { useCallback, useState, useSyncExternalStore } from 'react';

// Native plugin modules bind global topics to their host.
export function useCalendarRevision(): number {
  const revisionTopic = hostRevisionTopic('calendar');
  return useSyncExternalStore(
    (listener) => subscribeHubRevision(revisionTopic, listener),
    () => hubRevision(revisionTopic),
  );
}

/** A combined calendar refetches when any included computer raises its calendar revision. */
export function useCalendarRevisions(hostIds: readonly string[]): number {
  const key = hostIds.map((hostId) => hostRevisionTopic('calendar', hostId)).join('\n');
  const subscribe = useCallback(
    (listener: () => void) => {
      const offs = key ? key.split('\n').map((topic) => subscribeHubRevision(topic, listener)) : [];
      return () => {
        for (const off of offs) off();
      };
    },
    [key],
  );
  const snapshot = useSyncExternalStore(subscribe, () =>
    key
      ? key
          .split('\n')
          .map((topic) => hubRevision(topic))
          .join(',')
      : '',
  );
  // One counter over every topic, so a change on any computer is a new revision.
  const [seen, setSeen] = useState({ snapshot, revision: 0 });
  if (seen.snapshot !== snapshot) setSeen({ snapshot, revision: seen.revision + 1 });
  return seen.snapshot === snapshot ? seen.revision : seen.revision + 1;
}
