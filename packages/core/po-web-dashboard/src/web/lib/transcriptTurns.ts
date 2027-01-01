import type { TimelineEntry } from './sessionModel';

export interface TranscriptTurn {
  readonly kind: 'turn';
  readonly id: string;
  readonly entries: readonly TimelineEntry[];
  /** Source-order presentation, including unrelated rows without attributing them to this turn. */
  readonly sequence: readonly TimelineEntry[];
  readonly settled: boolean;
}

export type TranscriptTurnRow = TranscriptTurn | { readonly kind: 'entry'; readonly entry: TimelineEntry };

/**
 * One verified run, including steering and intermediate messages, not one assistant bubble.
 * Legacy markers alone prove no membership. Partial pages group only their verified
 * visible members, without claiming that the whole run is loaded. No timestamps are used.
 */
export function transcriptTurns(entries: readonly TimelineEntry[]): readonly TranscriptTurnRow[] {
  const membership = new Map<string, string>();
  const conflicts = new Set<string>();
  const settled = new Set<string>();
  const identities = (entry: TimelineEntry): readonly string[] => [
    entry.sourceEntryId ?? entry.id,
    ...(entry.sourceEntryIds ?? []),
  ];
  const associate = (id: string, turnId: string) => {
    const previous = membership.get(id);
    if (previous !== undefined && previous !== turnId) {
      conflicts.add(previous);
      conflicts.add(turnId);
    } else membership.set(id, turnId);
  };
  for (const entry of entries) {
    if (entry.kind !== 'settled' && entry.turnId) {
      for (const id of identities(entry)) associate(id, entry.turnId);
    }
    if (entry.kind !== 'settled') continue;
    const turnId = entry.turnId ?? (entry.id.startsWith('settled:') ? entry.id.slice('settled:'.length) : '');
    if (!turnId) continue;
    settled.add(turnId);
    if (entry.entryIds === undefined || entry.entryIds.length === 0) continue;
    for (const id of entry.entryIds) {
      associate(id, turnId);
    }
    associate(entry.sourceEntryId ?? entry.id, turnId);
  }
  for (const entry of entries) {
    const owners = new Set(
      identities(entry)
        .map((id) => membership.get(id))
        .filter((id) => id !== undefined),
    );
    if (owners.size > 1) for (const turnId of owners) conflicts.add(turnId);
  }
  const owner = (entry: TimelineEntry): string | undefined =>
    identities(entry)
      .map((id) => membership.get(id))
      .find((id) => id !== undefined);
  const groups = new Map<string, { group: TimelineEntry[]; first: number; last: number }>();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const turnId = owner(entry);
    if (!turnId || conflicts.has(turnId)) continue;
    const existing = groups.get(turnId);
    if (existing) {
      existing.group.push(entry);
      existing.last = index;
    } else {
      groups.set(turnId, { group: [entry], first: index, last: index });
    }
  }
  for (const [turnId, { group }] of groups) {
    if (group.every((entry) => entry.kind === 'settled')) groups.delete(turnId);
  }
  const spans = [...groups].map(([turnId, { group, first, last }]) => ({
    turnId,
    group,
    first,
    last,
  }));
  const overlapping = new Set<string>();
  let active: (typeof spans)[number] | undefined;
  for (const span of spans) {
    if (active && span.first <= active.last) {
      overlapping.add(active.turnId);
      overlapping.add(span.turnId);
      if (span.last > active.last) active = span;
    } else active = span;
  }
  const starts = new Map(spans.filter((span) => !overlapping.has(span.turnId)).map((span) => [span.first, span]));
  const rows: TranscriptTurnRow[] = [];
  for (let index = 0; index < entries.length; index++) {
    const span = starts.get(index);
    if (!span) rows.push({ kind: 'entry', entry: entries[index]! });
    else {
      rows.push({
        kind: 'turn',
        id: `turn:${span.turnId}`,
        entries: span.group,
        sequence: entries.slice(span.first, span.last + 1),
        settled: settled.has(span.turnId),
      });
      index = span.last;
    }
  }
  return rows;
}

/**
 * Presentation only: one response per prompt for a turn layout. Rows with no verified owner, such as
 * history reloaded mid-run or a draft that has not been stamped yet, join the response beside them
 * instead of falling back to bare rows. A prompt, or a second verified turn, starts a new response; a steer
 * still in flight joins the live response it was sent into.
 * `entries` keeps only verified members; `sequence` holds everything the response shows.
 */
export function responseTurns(rows: readonly TranscriptTurnRow[], live: boolean): readonly TranscriptTurnRow[] {
  interface MutableTurn {
    readonly kind: 'turn';
    readonly id: string;
    readonly entries: TimelineEntry[];
    readonly sequence: TimelineEntry[];
    settled: boolean;
  }
  const out: (MutableTurn | { readonly kind: 'entry'; readonly entry: TimelineEntry })[] = [];
  let open: MutableTurn | undefined;
  for (const row of rows) {
    // A completed settings switch stands between responses, never inside one.
    if (row.kind === 'entry' && row.entry.kind === 'switch') {
      out.push(row);
      open = undefined;
      continue;
    }
    if (row.kind === 'entry' && row.entry.kind === 'user' && !(row.entry.pending && live && open)) {
      out.push(row);
      open = undefined;
      continue;
    }
    const verified = row.kind === 'turn' && row.entries.length > 0;
    const sequence = row.kind === 'turn' ? row.sequence : [row.entry];
    if (open === undefined || (verified && (open.entries.length > 0 || sequence[0]?.kind === 'user'))) {
      open =
        row.kind === 'turn'
          ? {
              kind: 'turn',
              id: row.id,
              entries: [...row.entries],
              sequence: [...row.sequence],
              settled: row.settled,
            }
          : { kind: 'turn', id: `response:${row.entry.id}`, entries: [], sequence: [...sequence], settled: true };
      out.push(open);
      continue;
    }
    if (row.kind === 'turn') {
      for (const item of row.entries) open.entries.push(item);
      if (verified) open.settled = row.settled;
    }
    for (const item of sequence) open.sequence.push(item);
  }
  // While live, rows newer than any verified member (or a response with none) are still being written.
  const last = out.at(-1);
  if (live && last?.kind === 'turn' && !last.entries.includes(last.sequence.at(-1)!)) {
    last.settled = false;
  }
  // Leave notices in sequence so the turn renderer can fold them into activity.
  // A response with nothing the agent said or ran still uses plain rows.
  const result: TranscriptTurnRow[] = [];
  for (const row of out) {
    if (
      row.kind === 'turn' &&
      !row.sequence.some((entry) => entry.kind === 'assistant' || entry.kind === 'tool' || entry.kind === 'initiative')
    ) {
      for (const entry of row.sequence) result.push({ kind: 'entry', entry });
    } else {
      result.push(row);
    }
  }
  return result;
}

export type GroupedResponseFold = 'skip' | 'activity' | 'entry';

export type GroupedResponseRow<Entry, Item = Entry> =
  | { readonly kind: 'entry'; readonly entry: Entry }
  | { readonly kind: 'activity'; readonly key: string; readonly groupId?: string; readonly items: readonly Item[] };

/**
 * Shared linear fold of a turn's sequence into standalone rows and activity runs.
 * Server activity group IDs seed keys, not boundaries: hidden records can split a transport span.
 */
export function resolveGroupedResponseRows<Entry extends { id: string; activityGroupId?: string }>(
  sequence: readonly Entry[],
  fold: (entry: Entry) => GroupedResponseFold,
  priorKeys?: ReadonlyMap<string, string>,
): GroupedResponseRow<Entry>[] {
  const rows: GroupedResponseRow<Entry>[] = [];
  const usedKeys = new Set<string>();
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

/** The identity of one shown entry across prepends: its journal record, and its place when the record holds several messages. */
export function stableEntryKey(entry: { id: string; sourceEntryId?: string; deliveryIndex?: number }): string {
  const source = entry.sourceEntryId ?? entry.id;
  return entry.deliveryIndex === undefined ? source : `${source}#${entry.deliveryIndex}`;
}

/** Stable list key for a transcript row across prepends, evictions, and live appends. */
export function stableTranscriptRowKey(row: TranscriptTurnRow): string {
  if (row.kind === 'entry') return stableEntryKey(row.entry);
  if (row.id.startsWith('turn:')) return row.id;
  const anchor =
    row.sequence.find((entry) => entry.kind === 'assistant' || entry.kind === 'tool') ??
    row.sequence.find((entry) => entry.kind === 'initiative') ??
    row.sequence[0];
  if (!anchor) return row.id;
  if (anchor.activityGroupId) return `response:activity:${anchor.activityGroupId}`;
  return `response:${anchor.sourceEntryId ?? anchor.id}`;
}
