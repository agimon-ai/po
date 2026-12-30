import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  CheckIcon,
  ChevronRightIcon,
  EditIcon,
  FileIcon,
  FolderIcon,
  GlobeIcon,
  HelpIcon,
  SearchIcon,
  TerminalIcon,
  WorkflowIcon,
  WrenchIcon,
  markdownMediaReview,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type ComponentProps, Fragment, useContext, useMemo, useRef } from 'react';

import type { TimelineEntry } from '../../../lib/sessionModel';
import { type GroupedResponseRow, resolveGroupedResponseRows } from '../../../lib/transcriptTurns';
import { type ActivityRunState, historyStore } from '../../../stores/sessionStore';
import { ChildTranscriptSurfaceContext } from '../ChildTranscriptSurface';
import type { TranscriptTurnRenderProps } from '../Timeline';
import { toolActivitySummaries, toolOutputDescriptors } from '../ToolCard';
import {
  type ActivityEntry,
  ResponseActivitySurfaceContext,
  responseActivityStoreFor,
  webFold,
} from './ResponseActivitySheet';
import { ResponseOutputs } from './ResponseOutputs';
import { WorkingCue } from './WorkingCue';

export interface QuietTurnProps extends TranscriptTurnRenderProps {
  /**
   * False for a read-along window: rows never show as open, and a tap records the row so it opens once the
   * window's own click focuses the session. Defaults to true.
   */
  interactive?: boolean;
  /** A quiet "Reply ready" line under a finished reply. Defaults to true. */
  showReadyCue?: boolean;
  /** A working cue on its own line while words still stream after the last run. */
  trailingWorkingRow?: boolean;
}

type ToolRow = Extract<TimelineEntry, { kind: 'tool' }>;
type ActivityRunRow = Extract<GroupedResponseRow<TimelineEntry, ActivityEntry>, { kind: 'activity' }>;
const NO_RUNS: Readonly<Record<string, ActivityRunState>> = {};

/** The template arranges public transcript data; the host keeps history and actions. */
export function QuietTurn({
  turn,
  sessionId,
  slotProps,
  statuses,
  retained,
  renderEntry,
  dense = false,
  interactive = true,
  showReadyCue = true,
  trailingWorkingRow = false,
}: QuietTurnProps) {
  // Each turn keeps its own run keys, so a refreshed run keeps its row (and focus) instead of remounting.
  const priorKeys = useRef<ReadonlyMap<string, string>>(new Map());
  const { summaries, rows } = useMemo(() => {
    // Direct summaries split the compact run. Exec still counts in its run; its nested summaries follow it.
    const nextSummaries = new Map<string, readonly string[]>();
    for (const entry of turn.sequence) {
      if (entry.kind !== 'tool' || retained?.has(entry.id)) continue;
      const lines = toolActivitySummaries(entry, slotProps, statuses);
      if (lines.length > 0) nextSummaries.set(entry.id, lines);
    }
    // The whole response, including rows the host could not attribute (history reloaded mid-run).
    // webFold sends only tools and info notices to a run, so a run holds activity entries.
    const nextRows = resolveGroupedResponseRows(
      turn.sequence,
      (entry) =>
        retained?.has(entry.id) || (entry.kind === 'tool' && entry.name !== 'exec' && nextSummaries.has(entry.id))
          ? 'entry'
          : webFold(entry, statuses),
      priorKeys.current,
    ) as GroupedResponseRow<TimelineEntry, ActivityEntry>[];
    priorKeys.current = new Map(
      nextRows.flatMap((row) => (row.kind === 'activity' ? row.items.map((item) => [item.id, row.key] as const) : [])),
    );
    return { summaries: nextSummaries, rows: nextRows };
  }, [turn.sequence, slotProps, statuses, retained]);
  const tools = turn.sequence.filter((entry) => entry.kind === 'tool');
  const runs = rows.filter((row) => row.kind === 'activity');
  const lastRun = runs.at(-1);
  const working = !turn.settled || tools.some((entry) => entry.running);
  // Earlier failures the agent recovered from are counted, not flagged; only a failing last step ends badly.
  const lastTool = tools.at(-1);
  const t = useT();
  const reply = turn.entries.at(-1);
  const ready =
    !working &&
    !lastTool?.isError &&
    reply?.kind === 'assistant' &&
    !reply.streaming &&
    !reply.promptOverflow &&
    !reply.authExpired &&
    reply.text.trim().length > 0;
  const ending = working ? undefined : turnEnding(turn.sequence, lastTool);
  const endedRow =
    ending !== undefined && lastTool
      ? rows.find((row) => (row.kind === 'activity' ? row.items.includes(lastTool) : row.entry === lastTool))
      : undefined;
  const surface = useContext(ChildTranscriptSurfaceContext);
  const storeKey = surface?.storeKey ?? sessionId;
  const named = useContext(ResponseActivitySurfaceContext);
  const responseActivityStore = responseActivityStoreFor(surface?.surfaceId ?? named);
  const selection = useStore(responseActivityStore, (state) =>
    interactive && state?.sessionId === sessionId ? state : null,
  );
  const activityRuns = useStore(historyStore, (state) =>
    storeKey === null ? NO_RUNS : (state[storeKey]?.activityRuns ?? NO_RUNS),
  );
  const toolRunning = tools.some((entry) => entry.running);
  // A read-along window only records the tap; its own click focuses the session, and the row opens then.
  const select = (next: { kind: 'run' | 'summary'; entryId: string }, open: boolean) =>
    responseActivityStore.setState(() => (open ? null : { sessionId, ...next }));
  // Each run shows what its own tools produced, newest first, so a run with no assets shows no gallery.
  const outputsOf = (items: readonly ActivityEntry[]) =>
    items
      .flatMap((entry) => (entry.kind === 'tool' ? toolOutputDescriptors(entry, slotProps, statuses) : []))
      .reverse();

  const summarize = (entry: ToolRow, ended?: TurnEnding) => {
    const lines = summaries.get(entry.id);
    if (!lines) return null;
    const key = `summary:${entry.id}`;
    const open = selection?.kind === 'summary' && selection.entryId === entry.id;
    return (
      <SummaryRows
        key={key}
        dense={dense}
        entry={entry}
        lines={lines}
        open={open}
        ended={ended}
        onToggle={() => select({ kind: 'summary', entryId: entry.id }, open)}
      />
    );
  };

  const run = (row: ActivityRunRow) => {
    // The newest run carries the turn's progress and outcome; older runs only report their counts.
    const busy =
      row.items.some((entry) => entry.kind === 'tool' && entry.running) ||
      (working && row === lastRun && row === rows.at(-1));
    const open = selection?.kind === 'run' && row.items.some((item) => item.id === selection.entryId);
    const activity = (
      <ActivityRow
        key="row"
        anchorKey={row.key}
        totals={row.groupId === undefined ? undefined : activityRuns[row.groupId]?.totals}
        // A narrow column stacks entries under their avatar, so the avatar-column indent goes too.
        dense={dense}
        items={row.items}
        open={open}
        working={busy}
        ended={row === endedRow ? ending : undefined}
        onToggle={() => select({ kind: 'run', entryId: row.items[0]!.id }, open)}
      />
    );
    const outputs = outputsOf(row.items);
    const rest = [
      ...row.items.map((entry) => (entry.kind === 'tool' && entry.name === 'exec' ? summarize(entry) : null)),
      <RunOutputs
        key="outputs"
        anchorKey={`outputs:${row.key}`}
        dense={dense}
        items={outputs}
        review={markdownMediaReview(slotProps)}
      />,
    ];
    // Keep the tool group below its gallery even after the run settles.
    // One keyed list, so the row moves rather than remounts and keeps focus as it settles.
    return <Fragment key={row.key}>{busy || outputs.length > 0 ? [...rest, activity] : [activity, ...rest]}</Fragment>;
  };

  return (
    <div data-testid="quiet-turn" data-turn-id={turn.id} className="flex flex-col gap-5">
      {rows.map((row) =>
        row.kind === 'entry' ? (
          row.entry.kind === 'tool' && summaries.has(row.entry.id) ? (
            <Fragment key={row.entry.id}>
              {summarize(row.entry, row === endedRow ? ending : undefined)}
              <RunOutputs
                anchorKey={`outputs:${row.entry.sourceEntryId ?? row.entry.id}`}
                dense={dense}
                items={outputsOf([row.entry])}
                review={markdownMediaReview(slotProps)}
              />
            </Fragment>
          ) : (
            <Fragment key={row.entry.id}>{renderEntry(row.entry)}</Fragment>
          )
        ) : (
          run(row)
        ),
      )}
      {/* Words still streaming after the last run, or a prompt not yet answered, still show progress. */}
      {trailingWorkingRow && working && !toolRunning && rows.at(-1)?.kind !== 'activity' ? (
        <div
          data-testid="quiet-turn-working"
          className={
            dense ? 'flex min-h-8 items-center' : 'ml-[var(--po-avatar-indent,3rem)] flex min-h-8 items-center'
          }
        >
          <span className="ml-auto px-2.5">
            <WorkingCue />
          </span>
        </div>
      ) : null}
      {showReadyCue && ready ? (
        <span className="ml-auto flex items-center gap-1 text-xs text-po-dim">
          <CheckIcon aria-hidden className="size-3.5 text-po-green" />
          {t('webDashboard.quiet.turn.ready', 'Reply ready')}
        </span>
      ) : null}
    </div>
  );
}

/** A run's gallery, under the run it came from; nothing when the run made nothing. */
function RunOutputs({
  dense,
  anchorKey,
  ...props
}: ComponentProps<typeof ResponseOutputs> & { dense: boolean; anchorKey: string }) {
  if (props.items.length === 0) return null;
  return (
    <div data-anchor-key={anchorKey} className={dense ? 'min-w-0' : 'ml-[var(--po-avatar-indent,3rem)] min-w-0'}>
      <ResponseOutputs {...props} />
    </div>
  );
}

const TOOL_ICONS: Record<string, typeof WrenchIcon> = {
  bash: TerminalIcon,
  grep: SearchIcon,
  find: SearchIcon,
  ls: FolderIcon,
  read: FileIcon,
  edit: EditIcon,
  write: EditIcon,
  exec: WorkflowIcon,
  web_search: GlobeIcon,
  web_fetch: GlobeIcon,
  ask_user_question: HelpIcon,
};

/** The one-line rows for a call whose plugin says what it means to the person; tapping opens that call's card. */
function SummaryRows({
  entry,
  lines,
  open,
  ended,
  onToggle,
  dense = false,
}: {
  entry: ToolRow;
  lines: readonly string[];
  open: boolean;
  /** How the turn ended at this row, when it stopped here without the agent answering; `true` reads as failed. */
  ended?: TurnEnding | boolean;
  onToggle: () => void;
  /** A narrow column: no avatar-column indent. */
  dense?: boolean;
}) {
  const t = useT();
  const Icon = Object.hasOwn(TOOL_ICONS, entry.name) ? TOOL_ICONS[entry.name]! : WrenchIcon;
  return (
    <div
      data-testid="activity-summary"
      data-anchor-key={`summary:${entry.sourceEntryId ?? entry.id}`}
      className={
        dense ? 'min-w-0 text-sm text-po-text' : 'ml-[var(--po-avatar-indent,3rem)] min-w-0 text-sm text-po-text'
      }
    >
      {lines.map((line, index) => (
        <Button
          key={`${entry.id}:${index}`}
          variant="ghost"
          size="sm"
          className="-mx-2.5 min-h-8 w-[calc(100%+1.25rem)] [@media(hover:none)]:min-h-11 min-w-0 justify-start gap-2 px-2.5 text-left font-normal"
          aria-label={
            entry.isError
              ? t('webDashboard.quiet.turn.viewActivityFailed', 'View activity, {line}, failed', { line })
              : t('webDashboard.quiet.turn.viewActivity', 'View activity, {line}', { line })
          }
          aria-expanded={open}
          aria-busy={entry.name !== 'exec' && entry.running}
          onClick={onToggle}
          title={line}
        >
          <Icon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
          <span className="min-w-0 flex-1 truncate">{line}</span>
          {entry.name !== 'exec' && entry.running ? <WorkingCue /> : null}
          {entry.isError ? (
            <span className="flex shrink-0 items-center gap-1 text-po-red">
              <AlertIcon aria-hidden className="size-3.5" />
              {t('webDashboard.quiet.turn.failed', 'failed')}
            </span>
          ) : null}
          <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
        </Button>
      ))}
      <EndingCue ended={ended} />
    </div>
  );
}

export function ActivityRow({
  items,
  open,
  working,
  ended,
  onToggle,
  dense = false,
  anchorKey,
  totals,
}: {
  items: readonly ActivityEntry[];
  /** The run's stable row key, so a reader keeps its place when history pages in above it. */
  anchorKey?: string;
  /** The whole run as the host counted it, when paging cut its middle; `complete` false reads "N+". */
  totals?: ActivityRunState['totals'];
  open: boolean;
  working: boolean;
  /** How the turn ended at this row, when it stopped here without the agent answering; `true` reads as failed. */
  ended?: TurnEnding | boolean;
  onToggle: () => void;
  /** A narrow column: no avatar-column indent. */
  dense?: boolean;
}) {
  const t = useT();
  const tools = items.filter((entry) => entry.kind === 'tool');
  const names = [...new Set([...(totals?.names ?? []), ...tools.map((entry) => entry.name)])];
  const count = Math.max(totals?.calls ?? 0, tools.length);
  const summary =
    count === 0
      ? t('webDashboard.quiet.turn.activity', 'Activity')
      : totals !== undefined && !totals.complete
        ? t('webDashboard.quiet.turn.toolsMore', '{count}+ tools · {names}', { count, names: names.join(', ') })
        : count === 1
          ? t('webDashboard.quiet.turn.toolsOne', '{count} tool · {names}', { count, names: names.join(', ') })
          : t('webDashboard.quiet.turn.toolsMany', '{count} tools · {names}', { count, names: names.join(', ') });
  return (
    <div
      data-testid="activity-row"
      data-anchor-key={anchorKey}
      className={
        dense ? 'min-w-0 text-sm text-po-dim' : 'ml-[var(--po-avatar-indent,3rem)] min-w-0 text-sm text-po-dim'
      }
    >
      <Button
        variant="ghost"
        size="sm"
        className={`-mx-2.5 min-h-8 w-[calc(100%+1.25rem)] [@media(hover:none)]:min-h-11 min-w-0 justify-start gap-2 px-2.5 text-left font-normal ${open ? 'bg-po-tint-green/60 text-po-hi' : ''}`}
        aria-label={t('webDashboard.quiet.turn.viewActivitySummary', 'View activity, {summary}', { summary })}
        aria-expanded={open}
        aria-busy={working}
        onClick={onToggle}
        title={summary}
      >
        <span aria-hidden className="flex shrink-0 items-center gap-2">
          {names.slice(0, 3).map((name) => {
            const Icon = Object.hasOwn(TOOL_ICONS, name) ? TOOL_ICONS[name]! : WrenchIcon;
            return <Icon key={name} className="size-3.5" />;
          })}
        </span>
        <span className="min-w-0 flex-1 truncate">{summary}</span>
        {working ? <WorkingCue /> : null}
        <ChevronRightIcon aria-hidden className="size-3.5" />
      </Button>
      <EndingCue ended={ended} />
    </div>
  );
}

/**
 * Why a settled turn stopped at its last call, or nothing when the agent carried on.
 * The agent always answers a failed call unless the run was cut, so a failing last call followed by nothing was
 * stopped or interrupted (a user stop, a Po restart); an error notice after it is a real failure. Any reply after it,
 * including a provider failure message, already says how the turn ended.
 */
export type TurnEnding = 'failed' | 'interrupted';

export function turnEnding(sequence: readonly TimelineEntry[], lastTool: ToolRow | undefined): TurnEnding | undefined {
  if (!lastTool?.isError) return undefined;
  const after = sequence.slice(sequence.indexOf(lastTool) + 1);
  if (after.some((entry) => entry.kind === 'notice' && entry.tone === 'error')) return 'failed';
  if (after.some((entry) => entry.kind === 'assistant' && entry.text.trim().length > 0)) return undefined;
  return 'interrupted';
}

/** The quiet end-of-turn line, under the row it ended on; red only for a real failure. */
function EndingCue({ ended }: { ended: TurnEnding | boolean | undefined }) {
  const t = useT();
  if (!ended) return null;
  const failed = ended !== 'interrupted';
  return (
    <span
      data-testid="turn-ending"
      data-ending={failed ? 'failed' : 'interrupted'}
      className={`flex items-center gap-1.5 px-2.5 text-xs ${failed ? 'text-po-red' : 'text-po-dim'}`}
    >
      {failed ? <AlertIcon aria-hidden className="size-3.5" /> : null}
      {failed
        ? t('webDashboard.quiet.turn.endedFailed', 'Turn failed')
        : t('webDashboard.quiet.turn.interrupted', 'Stopped before finishing')}
    </span>
  );
}
