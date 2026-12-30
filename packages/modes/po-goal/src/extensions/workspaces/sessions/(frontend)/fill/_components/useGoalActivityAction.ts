import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useRef, useState } from 'react';

import {
  GOAL_CRITERIA_STATUS_KEY,
  GOAL_VIEW_STATUS_KEY,
  parseGoalCriteriaView,
  parseGoalStatusView,
} from '../../../../../../types/goalView';
import { goalActionAcknowledged } from '../_lib/goalCommands';

const ACK_TIMEOUT_MS = 10_000;

/** Sending a prompt is synchronous; the goal status is the confirmation. */
export function useGoalActivityAction(
  { sessionId, statuses, sendSessionFrame }: WebPluginSlotProps,
  onAcknowledged: () => void,
) {
  const raw = statuses[GOAL_VIEW_STATUS_KEY];
  const view = parseGoalStatusView(raw);
  const rawCriteria = statuses[GOAL_CRITERIA_STATUS_KEY];
  const criteriaView = parseGoalCriteriaView(rawCriteria);
  const inFlight = useRef(false);
  const [command, setCommand] = useState<string>();
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!command) return;
    const timer = setTimeout(() => {
      inFlight.current = false;
      setCommand(undefined);
      setError(true);
    }, ACK_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [command]);

  useEffect(() => {
    if (!command || !goalActionAcknowledged(command, raw, rawCriteria) || !inFlight.current) return;
    inFlight.current = false;
    // The new status confirms the request; close the form without discarding drafts on a failed send.
    // oxlint-disable-next-line react/set-state-in-effect
    setCommand(undefined);
    onAcknowledged();
  }, [command, raw, rawCriteria, onAcknowledged]);

  const send = (next: string) => {
    if (sessionId === null || inFlight.current) return;
    inFlight.current = true;
    setError(false);
    try {
      sendSessionFrame(sessionId, { type: 'prompt', message: next });
      setCommand(next);
    } catch {
      inFlight.current = false;
      setError(true);
    }
  };
  return {
    view,
    criteriaView,
    rawCriteria,
    pending: command !== undefined,
    error,
    clearError: () => setError(false),
    send,
  };
}
