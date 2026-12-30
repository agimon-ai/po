import { hostRevisionTopic, hubRevision, subscribeHubRevision } from '@agimon-ai/po-core/web';
import { useSyncExternalStore } from 'react';

export function useCalendarRevision(): number {
  const revisionTopic = hostRevisionTopic('calendar');
  return useSyncExternalStore(
    (listener) => subscribeHubRevision(revisionTopic, listener),
    () => hubRevision(revisionTopic),
  );
}
