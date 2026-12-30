import { useT } from '@agimon-ai/po-core/native';
import { LiveDuration } from '@agimon-ai/po-native-components';
import { useCallback } from 'react';
import type { StyleProp, TextStyle } from 'react-native';

import { formatRunDuration } from '../_lib/runDuration';
import { workflowDuration } from './dynamicWorkflowPresentation';

/** Bare workflow durations, updated without reconciling even the text leaf. */
export function WorkflowDuration({
  startedAt,
  endedAt,
  now,
  seconds = false,
  running = true,
  style,
}: {
  startedAt?: string | number;
  endedAt?: string | number;
  now?: number;
  seconds?: boolean;
  running?: boolean;
  style?: StyleProp<TextStyle>;
}) {
  const t = useT();
  const start = typeof startedAt === 'string' ? Date.parse(startedAt) : startedAt;
  const end = typeof endedAt === 'string' ? Date.parse(endedAt) : endedAt;
  const clock = useCallback(
    (clockNow: number) => {
      const at = now ?? clockNow;
      if (start === undefined || !Number.isFinite(start))
        return { text: seconds ? t('workflow.artifacts.pending', 'Not started') : '' };
      if (end !== undefined && !Number.isFinite(end)) return { text: '' };
      const text = seconds
        ? workflowDuration(start, end, at, t)
        : formatRunDuration(Math.max(0, (end ?? at) - start), t);
      // A pinned clock, a stopped run and a finished run all stay frozen.
      const live = now === undefined && running && end === undefined;
      return live ? { text, nextMs: seconds ? 1000 : 10_000 } : { text };
    },
    [start, end, now, seconds, running, t],
  );
  return <LiveDuration clock={clock} style={style} />;
}
