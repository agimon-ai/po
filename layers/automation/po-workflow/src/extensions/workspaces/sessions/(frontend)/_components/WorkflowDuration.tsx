import { useT } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useRef, useState } from 'react';

import { formatRunDuration } from '../_lib/runDuration';
import { workflowDuration } from './dynamicWorkflowPresentation';

/** Bare elapsed text, including the workflow graph's seconds format. Fixed now is for stories. */
export function WorkflowDuration({
  startedAt,
  endedAt,
  now,
  seconds = false,
  running = true,
}: {
  startedAt?: string | number;
  endedAt?: string | number;
  now?: number;
  seconds?: boolean;
  running?: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [mountedAt] = useState(Date.now);
  const t = useT();
  const start = typeof startedAt === 'string' ? Date.parse(startedAt) : startedAt;
  const end = typeof endedAt === 'string' ? Date.parse(endedAt) : endedAt;
  const textAt = useCallback(
    (clock: number) => {
      if (start === undefined || !Number.isFinite(start))
        return seconds ? t('workflow.artifacts.pending', 'Not started') : '';
      if (end !== undefined && !Number.isFinite(end)) return '';
      return seconds
        ? workflowDuration(start, end, clock, t)
        : formatRunDuration(Math.max(0, (end ?? clock) - start), t);
    },
    [start, end, seconds, t],
  );
  useEffect(() => {
    if (now !== undefined || !running || start === undefined || !Number.isFinite(start) || end !== undefined) return;
    const tick = () => {
      const node = ref.current?.firstChild;
      if (node) node.nodeValue = textAt(Date.now());
    };
    tick();
    const timer = setInterval(tick, seconds ? 1000 : 10_000);
    return () => clearInterval(timer);
  }, [start, end, now, seconds, running, textAt]);
  return <span ref={ref}>{textAt(now ?? mountedAt)}</span>;
}
