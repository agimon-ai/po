import { useEffect, useState, useCallback, useRef } from 'react';

import type { RunPage, SubagentRun } from '../../../../../types/webSubagents';

export type ReadRuns = (
  sessionId: string,
  query: { runId: string } | { offset: string },
  signal: AbortSignal,
) => Promise<RunPage>;

function reportClientError(message: string): void {
  const report = (globalThis as { reportError?: (error: unknown) => void }).reportError;
  if (typeof report === 'function') report(new Error(message));
}

/** Only the mounted fleet asks for older pages. Never let a previous session's answer enter this sheet. */
export function useRunHistory(
  sessionId: string | null,
  next: number | undefined,
  append: (id: string, page: RunPage, offset: number) => void,
  read: ReadRuns,
) {
  const pending = useRef<AbortController | undefined>(undefined);
  useEffect(
    () => () => {
      pending.current?.abort();
      pending.current = undefined;
    },
    [sessionId],
  );
  return useCallback(() => {
    if (!sessionId || next === undefined || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    void read(sessionId, { offset: String(next) }, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) append(sessionId, page, next);
      })
      .catch(() => {
        if (!controller.signal.aborted) reportClientError('Team history page unavailable.');
      })
      .finally(() => {
        if (pending.current === controller) pending.current = undefined;
      });
  }, [sessionId, next, append, read]);
}

export function useRunDetail(sessionId: string | null, row: SubagentRun | undefined, read: ReadRuns) {
  const [loaded, setLoaded] = useState<{ sessionId: string; run: SubagentRun }>();
  const id = row?.hasDetail ? row.runId : undefined;
  const revision = row?.lastUpdate;
  useEffect(() => {
    if (!sessionId || !id) return;
    const controller = new AbortController();
    void read(sessionId, { runId: id }, controller.signal)
      .then(({ runs }) => {
        const run = runs[0];
        if (!controller.signal.aborted && run?.runId === id && run.lastUpdate === revision)
          setLoaded({ sessionId, run });
      })
      .catch(() => {
        if (!controller.signal.aborted) reportClientError('Team run detail unavailable.');
      });
    return () => controller.abort();
  }, [sessionId, id, revision, read]);
  return loaded &&
    loaded.sessionId === sessionId &&
    loaded.run.runId === id &&
    loaded.run.lastUpdate === revision &&
    !row?.promptWithheld
    ? loaded.run
    : row;
}
