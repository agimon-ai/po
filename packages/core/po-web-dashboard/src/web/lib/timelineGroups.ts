import { t } from '@agimon-ai/po-core/web';
import type { StatusTone } from '@agimon-ai/po-web-components';

import type { TimelineEntry, ToolEntry } from './sessionModel';

/**
 * Runs of the same tool, gathered so the transcript draws one frame instead of
 * five.
 *
 * An agent rarely calls a tool once: it reads four files, or runs five
 * commands, and each call arrives as its own entry. Rendered one card apiece
 * that reads as repetition rather than as progress, so adjacent calls of the
 * same tool are handed to the timeline as a single unit. Grouping is decided
 * here, on the entry list alone, so it can be tested without a browser and the
 * component stays a renderer.
 */

/** Two calls are the fewest that can read as a repetition, so a lone call keeps its card. */
const MIN_GROUP = 2;

export interface SingleUnit {
  readonly kind: 'single';
  readonly entry: TimelineEntry;
  /** The entry's index in the source list, for the timeline's live-tail window. */
  readonly index: number;
}

export interface GroupUnit {
  readonly kind: 'group';
  readonly name: string;
  readonly entries: readonly ToolEntry[];
  /** The index of the last entry in the run, so a group is skipped only once it is fully above the tail. */
  readonly index: number;
}

export type TimelineUnit = SingleUnit | GroupUnit;

function isTool(entry: TimelineEntry | undefined): entry is ToolEntry {
  return entry?.kind === 'tool';
}

/**
 * The entries as units to render.
 *
 * `groupable` decides which tool names may be gathered: a tool whose renderer
 * presents itself as a message, not a card, has no frame to share and stays on
 * its own. Only adjacent entries group, so anything between two calls, an
 * assistant reply or a notice, ends the run and keeps the transcript in order.
 */
export function timelineUnits(
  entries: readonly TimelineEntry[],
  groupable: (name: string, entry: ToolEntry) => boolean,
): readonly TimelineUnit[] {
  const units: TimelineUnit[] = [];
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index];
    if (entry === undefined) break;
    if (!isTool(entry) || !groupable(entry.name, entry)) {
      units.push({ kind: 'single', entry, index });
      index += 1;
      continue;
    }
    const run: ToolEntry[] = [entry];
    let next = index + 1;
    while (next < entries.length) {
      const candidate = entries[next];
      if (!isTool(candidate) || candidate.name !== entry.name || !groupable(candidate.name, candidate)) break;
      run.push(candidate);
      next += 1;
    }
    if (run.length < MIN_GROUP) units.push({ kind: 'single', entry, index });
    else units.push({ kind: 'group', name: entry.name, entries: run, index: next - 1 });
    index = next;
  }
  return units;
}

/** The group's status follows its final call; earlier failures stay on their own rows. */
export function groupTone(entries: readonly ToolEntry[]): StatusTone {
  const last = entries.at(-1);
  return last?.running ? 'running' : last?.isError ? 'error' : 'ok';
}

/** `5 calls`, or `5 calls · 1 failed`, the line beside the tool's name in the group header. */
export function groupSummary(entries: readonly ToolEntry[]): string {
  const count =
    entries.length === 1
      ? t('webDashboard.timeline.callOne', '{count} call', { count: entries.length })
      : t('webDashboard.timeline.callOther', '{count} calls', { count: entries.length });
  const failed = entries.filter((entry) => entry.isError).length;
  if (failed === 0) return count;
  return `${count} · ${t('webDashboard.timeline.failedCount', '{count} failed', { count: failed })}`;
}
