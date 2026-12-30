import { t } from '@agimon-ai/po-core/native';
import type { NativeTranscriptContext, TimelineEntry } from '@agimon-ai/po-native-dashboard';

import { type ResponseFold, responseRows } from './responseRows';

/** A call's outcome as the phone journal carries it. */
export function callState(entry: TimelineEntry): { running: boolean; isError: boolean } {
  const state = entry.payload as { running?: boolean; isError?: boolean } | undefined;
  return { running: state?.running === true, isError: state?.isError === true };
}

/** Why a settled turn stopped at its last call; mirrors the web QuietTurn `turnEnding`. */
export type TurnEnding = 'failed' | 'interrupted';

/**
 * A failed last call the agent never answered was cut short (a stop, a Po restart); an error notice after it is a real
 * failure; any reply after it already says how the turn ended.
 */
export function turnEnding(
  entries: readonly TimelineEntry[],
  lastTool: TimelineEntry | undefined,
): TurnEnding | undefined {
  if (!lastTool || !callState(lastTool).isError) return undefined;
  const after = entries.slice(entries.indexOf(lastTool) + 1);
  if (after.some((entry) => entry.role === 'notice' && entry.tone === 'error')) return 'failed';
  if (after.some((entry) => entry.role === 'assistant' && entry.text.trim().length > 0)) return undefined;
  return 'interrupted';
}

type ActivityOf = (entry: TimelineEntry) => readonly string[];
type IsGroupable = (entry: TimelineEntry) => boolean;
const noActivity: ActivityOf = () => [];
const foldActivity = (entry: TimelineEntry, activityOf: ActivityOf, isGroupable?: IsGroupable) =>
  nativeFold(
    entry,
    (call) => (call.toolName !== 'exec' && activityOf(call).length > 0) || (isGroupable ? !isGroupable(call) : false),
  );

function* responses(entries: readonly TimelineEntry[], context?: NativeTranscriptContext) {
  // The dashboard supplies contiguous response sequences over the same mapped rows.
  const scopes = new Map(context?.responses?.map((scope) => [scope.entries[0], scope]));
  for (let at = 0; at < entries.length;) {
    const entry = entries[at]!;
    const scope = scopes.get(entry);
    if (scope) {
      at += scope.entries.length;
      yield {
        entries: scope.entries,
        working: !scope.settled || (at === entries.length && context?.streaming === true),
      };
    } else if (context?.responses || (entry.role === 'user' && !entry.pending)) {
      at += 1;
      yield { entries: [entry], working: false };
    } else {
      // Older hosts and static stories have no verified response scopes.
      const start = at++;
      while (at < entries.length && !(entries[at]!.role === 'user' && !entries[at]!.pending)) at += 1;
      yield { entries: entries.slice(start, at), working: at === entries.length && context?.streaming === true };
    }
  }
}

/** True when the trailing response already shows progress instead of needing a Working line. */
export function turnRunsTool(
  entries: readonly TimelineEntry[],
  context?: NativeTranscriptContext,
  activityOf: ActivityOf = noActivity,
): boolean {
  let tail: { entries: readonly TimelineEntry[]; working: boolean } | undefined;
  for (const scope of responses(entries, context)) tail = scope;
  if (!tail) return false;
  if (tail.entries.some((entry) => entry.role === 'tool' && callState(entry).running)) return true;
  if (!tail.working) return false;
  const last = tail.entries.filter((entry) => nativeFold(entry) !== 'skip').at(-1);
  return last !== undefined && foldActivity(last, activityOf) === 'activity';
}

/**
 * The phone's version of the web fold: the same rules over the native entry shape. `surfaced` keeps a call inline,
 * such as one with summaries or one whose renderer presents it as a message (`timelinePresentation === "message"`).
 */
export function nativeFold(
  entry: TimelineEntry,
  surfaced: (entry: TimelineEntry) => boolean = () => false,
): ResponseFold {
  if (entry.role === 'settled') return 'skip';
  if (entry.role === 'assistant' && !entry.text.trim()) return 'skip';
  if (entry.role === 'tool' && surfaced(entry)) return 'entry';
  if (entry.role === 'tool' || (entry.role === 'notice' && entry.tone === 'info')) return 'activity';
  return 'entry';
}

/** Fold each response independently and retain unchanged cells across live refreshes and page prepends. */
export function createActivityGrouper(
  activityOf: ActivityOf = noActivity,
  /** False for a call the host presents as a message, which stays inline instead of folding into a run. */
  isGroupable?: IsGroupable,
): (entries: readonly TimelineEntry[], context?: NativeTranscriptContext) => TimelineEntry[] {
  let previous = new Map<string, TimelineEntry>();
  let previousKeyByMember = new Map<string, string>();
  return (entries, context) => {
    const next = new Map<string, TimelineEntry>();
    const nextKeyByMember = new Map<string, string>();
    const out: TimelineEntry[] = [];
    // One row per surfaced call, keeping its object while the call and its summaries are unchanged.
    const summaryRow = (call: TimelineEntry, lines: readonly string[], ended?: TurnEnding): TimelineEntry => {
      const id = `summary:${call.id}`;
      const old = previous.get(id);
      const payload = old?.payload as { lines?: readonly string[]; ended?: TurnEnding } | undefined;
      const same =
        old !== undefined &&
        old.calls?.[0] === call &&
        payload !== undefined &&
        payload.ended === ended &&
        payload.lines?.length === lines.length &&
        lines.every((line, at) => line === payload.lines?.[at]);
      const row: TimelineEntry = same ? old : { id, role: 'tools', text: '', calls: [call], payload: { lines, ended } };
      next.set(id, row);
      return row;
    };
    const usedKeys = new Set<string>();
    for (const scope of responses(entries, context)) {
      const summaries = new Map<string, readonly string[]>();
      const tools = scope.entries.filter((entry) => entry.role === 'tool');
      for (const call of tools) {
        if (context?.retained?.has(call.id)) continue;
        const lines = activityOf(call);
        if (lines.length > 0) summaries.set(call.id, lines);
      }
      const rows = responseRows(
        scope.entries,
        (entry) =>
          context?.retained?.has(entry.id)
            ? 'entry'
            : foldActivity(entry, (call) => summaries.get(call.id) ?? [], isGroupable),
        previousKeyByMember,
        usedKeys,
      );
      const working = scope.working || tools.some((call) => callState(call).running);
      const lastTool = tools.at(-1);
      const ending = working ? undefined : turnEnding(scope.entries, lastTool);
      const failed = ending === undefined ? undefined : lastTool;
      for (const row of rows) {
        if (row.kind === 'entry') {
          const lines = summaries.get(row.entry.id);
          out.push(lines ? summaryRow(row.entry, lines, row.entry === failed ? ending : undefined) : row.entry);
          continue;
        }
        const calls = row.items.filter((item) => item.role === 'tool');
        const busy = calls.some((call) => callState(call).running) || (working && row === rows.at(-1));
        const ended = failed !== undefined && calls.includes(failed) ? ending : undefined;
        const id = row.key;
        const old = previous.get(id);
        const payload = old?.payload as { busy?: boolean; ended?: TurnEnding } | undefined;
        const same =
          old !== undefined &&
          payload?.busy === busy &&
          payload.ended === ended &&
          old.calls?.length === row.items.length &&
          row.items.every((item, at) => old.calls?.[at] === item);
        const group: TimelineEntry = same
          ? old
          : { id, role: 'tools', text: '', calls: row.items, payload: { busy, ended } };
        next.set(id, group);
        for (const item of row.items) nextKeyByMember.set(item.id, id);
        if (!busy) out.push(group);
        for (const call of calls) {
          const lines = summaries.get(call.id);
          if (call.toolName === 'exec' && lines) out.push(summaryRow(call, lines));
        }
        if (busy) out.push(group);
      }
    }
    previous = next;
    previousKeyByMember = nextKeyByMember;
    return out;
  };
}

/** One slide of a run's gallery: a picture a call returned. Printed text stays in the Activity sheet. */
export type RunOutput = { id: string; title: string; image: { data: string; mimeType: string } };

const IMAGE_TYPES = /^image\/(?:png|jpeg|webp|gif)$/u;

/** A short sentence-case label for a raw tool name: `design.componentVisual` reads "Component visual". */
function outputTitle(name: string): string {
  const words = (name.split('.').pop() ?? name)
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/[_-]+/gu, ' ')
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * What the web gallery shows for a run: every finished call's pictures and, for exec, its nested calls' pictures.
 * Images still sent by reference have no data and wait for their read.
 */
// ponytail: the exec rules repeat po-codemode's execToolOutputs, since a template may not import a plugin.
// Move them behind a native `outputs` renderer hook if a second plugin needs a gallery on the phone.
export function runOutputs(items: readonly TimelineEntry[]): RunOutput[] {
  return items
    .flatMap((entry) => {
      const payload = record(entry.payload);
      if (entry.role !== 'tool' || payload === undefined || payload.running === true) return [];
      const name = entry.toolName ?? 'Tool';
      const exec = name === 'exec';
      const callId = typeof payload.toolCallId === 'string' ? payload.toolCallId : entry.id;
      const outputs: RunOutput[] = [];
      const calls = exec ? record(record(payload.result)?.details)?.calls : undefined;
      const callList = (Array.isArray(calls) ? calls : []).map(record);
      const collect = (result: unknown, key: string, title: string) => {
        const content = record(result)?.content;
        const blocks = (Array.isArray(content) ? content : []).map(record);
        blocks.forEach((block, index) => {
          if (block?.type !== 'image' || typeof block.data !== 'string' || typeof block.mimeType !== 'string') return;
          if (!IMAGE_TYPES.test(block.mimeType)) return;
          outputs.push({
            id: `${callId}:${key}:image:${String(index)}`,
            title,
            image: { data: block.data, mimeType: block.mimeType },
          });
        });
      };
      if (exec) {
        callList.forEach((call, index) => {
          if (typeof call?.name === 'string') collect(call.result, `call:${String(index)}`, outputTitle(call.name));
        });
      }
      collect(
        payload.result,
        'returned',
        exec ? t('templateElegant.activity.scriptOutput', 'Script') : outputTitle(name),
      );
      return outputs;
    })
    .reverse();
}

/** Resolve a selected output without changing it when earlier slides arrive. */
export function outputIndex(items: readonly RunOutput[], selectedId: string | undefined): number {
  return Math.max(
    0,
    items.findIndex((item) => item.id === selectedId),
  );
}

/** A count for tools, never a zero-tool label for a notice-only run. */
export function activityCount(count: number, translate = t): string {
  if (count === 0) return translate('templateElegant.responseActivity.title', 'Activity');
  return count === 1
    ? translate('templateElegant.activity.toolCountOne', '{count} tool', { count })
    : translate('templateElegant.activity.toolCountMany', '{count} tools', { count });
}
export interface NativeActivitySelection {
  kind: 'run' | 'summary';
  entryId: string;
}

export type ResolvedNativeActivity =
  | { kind: 'run'; items: readonly TimelineEntry[] }
  | { kind: 'summary'; call: TimelineEntry };

/** A cut run's omitted middle the sheet still has to read: what it shows while loading or after a failure. */
export function activityRunGap(
  run: { groupCursor: string | null; omittedCalls: number; loading: boolean; error: string | null } | undefined,
): { cursor: string; state: 'loading' | 'error'; error: string | null; started: boolean } | null {
  if (run === undefined || run.omittedCalls <= 0 || run.groupCursor === null) return null;
  return {
    cursor: run.groupCursor,
    state: run.error === null ? 'loading' : 'error',
    error: run.error,
    started: run.loading,
  };
}

/** Resolves a hoisted sheet selection live against the current grouped transcript entries. */
export function resolveNativeActivitySelection(
  entries: readonly TimelineEntry[],
  selection: NativeActivitySelection | null,
): ResolvedNativeActivity | null {
  if (selection === null) return null;
  for (const entry of entries) {
    if (entry.role !== 'tools') continue;
    const isSummary = Boolean((entry.payload as { lines?: readonly string[] } | undefined)?.lines);
    if (selection.kind === 'summary') {
      const call = entry.calls?.[0];
      if (isSummary && call?.id === selection.entryId) return { kind: 'summary', call };
    } else if (!isSummary) {
      const items = entry.calls ?? [];
      if (items.some((item) => item.id === selection.entryId)) return { kind: 'run', items };
    }
  }
  return null;
}
