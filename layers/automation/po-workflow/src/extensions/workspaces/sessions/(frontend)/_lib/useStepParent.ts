import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';

import { readable } from './childWorkflow';
import { stepPlace, type StepPlace } from './stepPlace';

/** Only step-scoped durable history can fill an empty channel. A newer live match wins. */
export function useStepParent(
  sessionId: string | null,
  parent: string | undefined,
  place: StepPlace | undefined,
  resolveSessionLiveStatus: WebPluginSlotProps['resolveSessionLiveStatus'],
  lookupParent: (sessionId: string) => Promise<StepPlace['run'][] | undefined>,
  workflows: typeof import('./workflowsStore').workflows,
  t: (key: string, fallback: string) => string,
) {
  const ownerId = place?.run.ownerSessionId ?? parent;
  const denied =
    !!resolveSessionLiveStatus &&
    ((!!parent && !readable(resolveSessionLiveStatus(parent))) ||
      (!!ownerId && !readable(resolveSessionLiveStatus(ownerId))));
  const [attempt, retry] = useState(0);
  const [lookup, setLookup] = useState<{ id: string; state: 'error' | 'unavailable' | 'denied' | 'loading' }>();
  const missing = sessionId !== null && !place && !denied;
  useEffect(() => {
    if (!missing || sessionId === null) return;
    let current = true;
    void lookupParent(sessionId)
      .then((runs) => {
        if (!current) return;
        if (!runs || !stepPlace(runs, sessionId)) {
          setLookup({ id: sessionId, state: runs ? 'unavailable' : 'denied' });
          return;
        }
        workflows.update(sessionId, (s) => (stepPlace(s.parentRuns, sessionId) ? s : { ...s, parentRuns: runs }));
      })
      .catch(() => {
        // Only the active lookup may show Retry. A transport failure is not evidence of denial or a missing parent.
        if (current) setLookup({ id: sessionId, state: 'error' });
      });
    return () => {
      current = false;
    };
  }, [missing, sessionId, attempt, lookupParent, workflows]);
  const status = denied ? 'denied' : lookup?.id === sessionId ? lookup.state : 'loading';
  const label =
    status === 'denied'
      ? t('workflow.ui.parentDenied', 'Parent workflow access denied.')
      : status === 'unavailable'
        ? t('workflow.ui.parentMissing', 'Parent workflow unavailable.')
        : status === 'error'
          ? t('workflow.ui.parentError', 'Could not load parent workflow.')
          : t('workflow.ui.parentLoading', 'Loading parent workflow…');
  return {
    denied,
    status,
    label,
    retry: () => {
      if (sessionId) {
        setLookup({ id: sessionId, state: 'loading' });
        retry((x) => x + 1);
      }
    },
  };
}
