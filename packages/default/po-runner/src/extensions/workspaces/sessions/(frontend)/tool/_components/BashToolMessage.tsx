import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  AnsiText,
  Button,
  FileIcon,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  type StatusTone,
  SyntaxText,
  toolTone,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { runnerLogTab } from '../../_components/RunnerLogPanel';
import { RunnerStopButton } from '../../_components/RunnerStopButton';
import { requestRunnerStop, runners } from '../../_lib/runnersStore';
import {
  backgroundOutcome,
  type BashStatusTone,
  bashCommandText,
  bashResultDetails,
  bashResultView,
  formatBashCommand,
  formatBashFlags,
} from '../_lib/bashToolFormat';

const STATUS_TONE: Record<BashStatusTone, StatusTone> = {
  running: 'running',
  ok: 'ok',
  error: 'error',
  background: 'info',
};

// ponytail: a guess at what a collapsed header row shows before it truncates;
// the body repeats a longer command in full. Measuring the header would be exact.
const HEADER_COMMAND_FITS = 60;

/**
 * The bash tool's timeline item, the web half of renderBashCall and
 * renderBashResult. Collapsed it is a single header row: the tool name, the
 * command shortened to one line, its modifiers, and the outcome badge, so a
 * transcript of many calls stays scannable. Expanding it opens the body: the
 * command exactly as it was run, then the whole tail the frame carries, each
 * in its own scroll box so one chatty command cannot own the viewport. A
 * command promoted to a background runner offers the same stop the activity
 * dock does, for as long as the runners channel reports it running.
 */
export function BashToolMessage({
  sessionId,
  args,
  result,
  output,
  running,
  isError,
  sendSessionFrame,
  openTransientTab,
}: ToolMessageRenderProps) {
  const t = useT();
  const details = bashResultDetails(result?.details);
  // A sequence owns several process logs, never a process or log tab of its own.
  const processId = details.sequenceId === undefined ? details.id : undefined;
  const runnerId = details.promoted === true ? processId : undefined;
  const run = useStore(runners.store, (state) =>
    processId === undefined ? undefined : runners.select(state, sessionId).runs.find((entry) => entry.id === processId),
  );
  const stopping = useStore(
    runners.store,
    (state) => runnerId !== undefined && runners.select(state, sessionId).stopRequested.includes(runnerId),
  );
  const stopFailed = useStore(
    runners.store,
    (state) => runnerId !== undefined && runners.select(state, sessionId).stopFailure?.runId === runnerId,
  );
  const rawCommand = bashCommandText(args.command);
  const command = formatBashCommand(args.command, t);
  const flags = formatBashFlags(args);
  const stoppable = sessionId !== null && runnerId !== undefined && run !== undefined && run.exit === undefined;
  // The tool call returned when the run went to the background; the card's
  // outcome is the runner's, so it never reads Completed while still running.
  const background = runnerId === undefined ? undefined : backgroundOutcome(run, t);

  return (
    <MessageItem tone={background?.tone ?? toolTone({ running, isError })} expandable>
      {({ expanded }) => {
        // Nothing is shown until the card is open, so the body always reads the
        // unclipped view; the collapsed state has no lines to bound.
        const view = bashResultView(
          {
            details: result?.details,
            output,
            expanded: true,
            isPartial: running,
            isError,
          },
          t,
        );
        return (
          <>
            {/* no-untranslated-jsx: ignore - tool name */}
            <MessageItemHeader title="bash" {...(background ? { badge: background.badge } : {})}>
              <span data-testid="tool-call-bash" className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                <span className="min-w-0 flex-1 truncate font-mono text-po-text">{command}</span>
                {flags.length > 0 ? (
                  <span className="hidden min-w-0 max-w-48 shrink truncate text-po-dim @sm:inline">
                    · {flags.join(' · ')}
                  </span>
                ) : null}
              </span>
              {/* The log and the stop live in the header, not the body: a
                  collapsed row still has to reach the whole log and still has
                  to be able to stop a run it promoted to the background. */}
              {run !== undefined && sessionId !== null ? (
                <Button
                  variant="outline"
                  size="xs"
                  data-testid="tool-result-bash-open-log"
                  title={t('runner.ui.openThisRunnersFullLog', "open this runner's full log")}
                  onClick={(event) => {
                    event.stopPropagation();
                    openTransientTab(runnerLogTab(run));
                  }}
                  className="shrink-0 gap-1 px-1.5 "
                >
                  <FileIcon className="size-3" />
                  {t('runner.ui.logLabel', 'Log')}
                </Button>
              ) : null}
              {stoppable && runnerId !== undefined ? (
                <RunnerStopButton
                  name={run.name}
                  stopping={stopping}
                  failed={stopFailed}
                  size="xs"
                  data-testid="tool-result-bash-stop"
                  onStop={() => requestRunnerStop(sendSessionFrame, sessionId, runnerId)}
                  className="shrink-0"
                />
              ) : null}
            </MessageItemHeader>
            {expanded ? (
              <MessageItemBody data-testid="tool-result-bash" className="flex flex-col gap-2">
                {/* The header shortens the command to one row; the body shows it
                    as actually run, wrapped and coloured, only when the header
                    could not. */}
                {rawCommand.length > 0 && (rawCommand !== command || rawCommand.length > HEADER_COMMAND_FITS) ? (
                  <SyntaxText
                    data-testid="tool-result-bash-command"
                    grammar="shell"
                    text={rawCommand}
                    className="max-h-40 overflow-auto text-po-text"
                  />
                ) : null}
                {/* The tail arrives with the colours the command wrote: the
                    log keeps them, and only the model's copy is flattened. */}
                {view.lines.length > 0 ? (
                  <AnsiText
                    data-testid="tool-result-bash-output"
                    text={view.lines.join('\n')}
                    className="max-h-96 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-po-border-soft border-t pt-2 font-mono text-po-dim"
                  />
                ) : null}
                {view.status ? (
                  <MessageItemStatus
                    data-testid="tool-result-bash-status"
                    tone={STATUS_TONE[view.status.tone]}
                    glyph={view.status.glyph}
                    className="min-w-0"
                  >
                    <span className="break-words">{view.status.text}</span>
                  </MessageItemStatus>
                ) : null}
              </MessageItemBody>
            ) : null}
          </>
        );
      }}
    </MessageItem>
  );
}
