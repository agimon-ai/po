/**
 * A message, or a run of tool calls and status notes with a stable key.
 * `Item` lets a host name the narrower type its fold sends to runs.
 */
export type ResponseRow<Entry, Item = Entry> =
  | { kind: 'entry'; entry: Entry }
  | { kind: 'activity'; key: string; groupId?: string; items: Item[] };

/** How one entry folds: hidden, into the current run, or shown where it happened, closing the run before it. */
export type ResponseFold = 'skip' | 'activity' | 'entry';

/**
 * Tool calls stay with the message that introduced them, so "Now checking it:" is followed by its own
 * activity, not by the next message. Calls before any message form their own run; a person's steering
 * message starts a new run, and so does any row shown inline (an error, a note from another session),
 * which keeps it after the calls that came before it. Server group IDs seed keys, not boundaries.
 * ponytail: mirrors the dashboard fold for downloaded bundles on older native hosts.
 */
export function responseRows<Entry extends { id: string; activityGroupId?: string }>(
  sequence: readonly Entry[],
  fold: (entry: Entry) => ResponseFold,
  priorKeys?: ReadonlyMap<string, string>,
  usedKeys = new Set<string>(),
): ResponseRow<Entry>[] {
  const rows: ResponseRow<Entry>[] = [];
  let run: Entry[] = [];
  let runGroupId: string | undefined;
  const close = (): void => {
    if (run.length > 0) {
      const memberKey = `activity:${run[0]!.id}`;
      let key = runGroupId === undefined ? memberKey : `activity:${runGroupId}`;
      for (const item of run) {
        const prior = priorKeys?.get(item.id);
        if (prior === undefined || usedKeys.has(prior)) continue;
        key = prior;
        break;
      }
      if (usedKeys.has(key)) key = memberKey;
      for (let suffix = 2; usedKeys.has(key); suffix += 1) key = `${memberKey}:${suffix}`;
      usedKeys.add(key);
      rows.push({
        kind: 'activity',
        key,
        ...(runGroupId === undefined ? {} : { groupId: runGroupId }),
        items: run,
      });
    }
    run = [];
    runGroupId = undefined;
  };
  for (const entry of sequence) {
    const kind = fold(entry);
    if (kind === 'skip') continue;
    if (kind === 'activity') {
      runGroupId ??= entry.activityGroupId;
      run.push(entry);
      continue;
    }
    close();
    rows.push({ kind: 'entry', entry });
  }
  close();
  return rows;
}
