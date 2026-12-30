import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  ansiSpans,
  Button,
  FileIcon,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  type StatusTone,
  SyntaxLine,
  toolTone,
  useSyntaxLines,
} from '@agimon-ai/po-native-components';
import type { NativeColorToken, PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { useRunners } from '../../_components/runnerHooks.native';
import { runnerLogTab } from '../../_components/RunnerLogPanel.native';
import { RunnerStopButton } from '../../_components/RunnerStopButton.native';
import { requestRunnerStop } from '../../_lib/runnersStore.native';
import {
  backgroundOutcome,
  type BashStatusTone,
  bashCommandText,
  bashResultDetails,
  bashResultView,
  formatBashCommand,
} from '../_lib/bashToolFormat';

const STATUS_TONE: Record<BashStatusTone, StatusTone> = {
  running: 'running',
  ok: 'ok',
  error: 'error',
  background: 'info',
};

/** Lets the shell grammar colour the command; the path is only a grammar hint. */
const SHELL_HINT = { path: 'command.sh' };
const ANSI_CLASS_PREFIX = 'text-po-';
/**
 * Previews are cut to a few lines rather than scrolled: a scroll box inside the
 * feed traps the vertical swipe meant for the feed. The whole text is one tap
 * away in the runner's log.
 */
const COMMAND_PREVIEW_LINES = 6;
const OUTPUT_PREVIEW_LINES = 12;

/**
 * The ANSI span's named colour as a theme token. Exact 256 and truecolour
 * runs stay in the output's own ink, since the phone keeps to theme tokens.
 */
function ansiToken(className: string | undefined): NativeColorToken | undefined {
  return className?.startsWith(ANSI_CLASS_PREFIX) === true
    ? (className.slice(ANSI_CLASS_PREFIX.length) as NativeColorToken)
    : undefined;
}

/** The command as it was run, wrapped and coloured as the shell it is. */
function CommandText({ text }: { text: string }) {
  const lines = text.split('\n').slice(0, COMMAND_PREVIEW_LINES);
  const spans = useSyntaxLines(text, SHELL_HINT);
  return (
    <View testID="tool-result-bash-command">
      {lines.map((line, index) => (
        <SyntaxLine key={index} selectable spans={spans?.[index]} text={line} style={[styles.mono, styles.text]} />
      ))}
    </View>
  );
}

/** The tail with the colours the command wrote, bounded so one chatty command cannot own the card. */
function OutputText({ lines }: { lines: readonly string[] }) {
  return (
    <View testID="tool-result-bash-output" style={styles.outputBox}>
      <Text selectable style={[styles.mono, styles.dim]}>
        {ansiSpans(lines.slice(-OUTPUT_PREVIEW_LINES).join('\n')).map((span, index) => {
          const token = ansiToken(span.className);
          return (
            <Text
              key={index}
              style={[
                token !== undefined && styles.ink(token),
                span.bold === true && styles.bold,
                span.italic === true && styles.italic,
                span.underline === true && styles.underline,
              ]}
            >
              {span.text}
            </Text>
          );
        })}
      </Text>
    </View>
  );
}

/**
 * The bash tool's timeline item on native, as the web's: the command shortened
 * to one row in the header with the runner's log and stop beside it, and once
 * expanded the command as it was run, the tail and its status.
 * A failed call shows only the reason in red; the header carries the failure.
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
  const session = useRunners(sessionId);
  const run = processId === undefined ? undefined : session.runs.find((entry) => entry.id === processId);
  const stopping = runnerId !== undefined && session.stopRequested.includes(runnerId);
  const rawCommand = bashCommandText(args.command);
  const command = formatBashCommand(args.command, t);
  const stoppable = sessionId !== null && runnerId !== undefined && run !== undefined && run.exit === undefined;
  const background = runnerId === undefined ? undefined : backgroundOutcome(run, t);

  return (
    <MessageItem tone={background?.tone ?? toolTone({ running, isError })} expandable>
      {({ expanded }) => {
        const view = bashResultView(
          { details: result?.details, output, expanded: true, isPartial: running, isError },
          t,
        );
        const reason = view.lines.length > 0 ? view.lines.join('\n') : output;
        return (
          <>
            {/* no-untranslated-jsx: ignore - tool name */}
            <MessageItemHeader title="bash" {...(background ? { badge: background.badge } : {})}>
              <View testID="tool-call-bash" style={styles.summary}>
                <Text numberOfLines={1} style={[styles.mono, styles.command]}>
                  {command}
                </Text>
                {/* The collapsed row still reaches the whole log; Stop sits in the body, clear of this target. */}
                {run !== undefined && sessionId !== null ? (
                  <Button
                    variant="outline"
                    size="xs"
                    testID="tool-result-bash-open-log"
                    accessibilityLabel={t('runner.ui.openThisRunnersFullLog', "open this runner's full log")}
                    onPress={() => openTransientTab(runnerLogTab(run))}
                  >
                    <View style={styles.buttonLabel}>
                      <FileIcon size={10} />
                      <Text style={[styles.sans, styles.buttonText]}>{t('runner.ui.logLabel', 'Log')}</Text>
                    </View>
                  </Button>
                ) : null}
              </View>
            </MessageItemHeader>
            {!expanded ? null : isError ? (
              <MessageItemBody testID="tool-result-bash">
                <Text selectable style={[styles.mono, styles.error]}>
                  {reason}
                </Text>
              </MessageItemBody>
            ) : (
              <MessageItemBody testID="tool-result-bash" style={styles.body}>
                {rawCommand.length > 0 ? <CommandText text={rawCommand} /> : null}
                {view.lines.length > 0 ? <OutputText lines={view.lines} /> : null}
                {view.lines.length > OUTPUT_PREVIEW_LINES && run !== undefined ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    testID="tool-result-bash-full-log"
                    style={styles.start}
                    onPress={() => openTransientTab(runnerLogTab(run))}
                  >
                    {t('runner.ui.openFullLog', 'Open full log')}
                  </Button>
                ) : null}
                {view.status ? (
                  <MessageItemStatus
                    testID="tool-result-bash-status"
                    tone={STATUS_TONE[view.status.tone]}
                    glyph={view.status.glyph}
                  >
                    {view.status.text}
                  </MessageItemStatus>
                ) : null}
                {stoppable && runnerId !== undefined ? (
                  <RunnerStopButton
                    testID="tool-result-bash-stop"
                    name={run.name}
                    stopping={stopping}
                    failed={session.stopFailure?.runId === runnerId}
                    onStop={() => requestRunnerStop(sendSessionFrame, sessionId, runnerId)}
                    style={styles.stretch}
                  />
                ) : null}
              </MessageItemBody>
            )}
          </>
        );
      }}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  // The command is the whole point of the row; the buttons beside it keep their size.
  command: { flex: 1, minWidth: 0, color: theme.colors.text },
  buttonLabel: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
  buttonText: { fontSize: theme.fontSize.xs, color: theme.colors.text },
  body: { gap: theme.spacing(2) },
  start: { alignSelf: 'flex-start' },
  stretch: { alignSelf: 'stretch' },
  outputBox: {
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
    paddingTop: theme.spacing(2),
  },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  error: { color: theme.colors.red },
  ink: (token: NativeColorToken) => ({ color: theme.colors[token] }),
  bold: { fontWeight: 'bold' },
  italic: { fontStyle: 'italic' },
  underline: { textDecorationLine: 'underline' },
}));
