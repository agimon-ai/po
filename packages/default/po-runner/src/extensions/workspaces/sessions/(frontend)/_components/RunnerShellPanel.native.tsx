import { useT, t as translate } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { fontOf, Button, InfoStrip, SearchIcon } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { runnerApiErrorCode } from '../../../../../types/webRunnerLog';
import type { RunnerRunView } from '../../../../../types/webRunners';
import { runnerApiErrorText } from '../_lib/format';
import { requestRunnerStop } from '../_lib/runnersStore.native';
import { readRunnerScreen, sendRunnerInput } from '../_lib/screenApi.native';
import { useRunners } from './runnerHooks.native';
import { RunnerLogPanel, RunnerRunHeader, runnerLogTab } from './RunnerLogPanel.native';
import { RunnerStopButton } from './RunnerStopButton.native';

/** The host renders genuine terminal bytes; this package owns every scoped API call. */
export function runnerShellTab(run: RunnerRunView) {
  const t = translate;
  return {
    id: `runner-shell-${run.id}`,
    label: t('runner.ui.shellTab', 'shell · {name}', { name: run.name }),
    panel: (props: WebPluginSlotProps) => <RunnerShellPanel {...props} runId={run.id} />,
  };
}

/**
 * One terminal runner, full screen. A phone keyboard has no Ctrl key, so
 * Interrupt sends Ctrl-C; Search opens the runner's log, which the sink keeps
 * scrubbed beside the raw bytes for exactly that.
 */
export function RunnerShellPanel(props: WebPluginSlotProps & { runId: string }) {
  if (props.canInteract !== true) {
    return <RunnerLogPanel {...props} runId={props.runId} />;
  }
  return <InteractiveRunnerShellPanel {...props} />;
}

function InteractiveRunnerShellPanel({
  sessionId,
  runId,
  renderRunnerTerminal,
  sendSessionFrame,
  openTransientTab,
}: WebPluginSlotProps & { runId: string }) {
  const t = useT();
  const session = useRunners(sessionId);
  const run = session.runs.find((candidate) => candidate.id === runId);
  const live = run?.state === 'running';
  const stopping = session.stopRequested.includes(runId);
  /** A keystroke or Interrupt the pane refused, shown instead of rejecting unhandled. */
  const [inputError, setInputError] = useState('');
  const request = useMemo(
    () =>
      sessionId === null
        ? undefined
        : {
            key: `${sessionId}:${runId}`,
            read: (from: number, generation: string | undefined, signal: AbortSignal) =>
              readRunnerScreen(sessionId, runId, from, generation, signal),
            write: (text: string) =>
              sendRunnerInput(sessionId, runId, text).then(
                () => setInputError(''),
                (error: unknown) => {
                  setInputError(
                    error instanceof Error
                      ? runnerApiErrorText(runnerApiErrorCode(error.cause), error.message, translate)
                      : String(error),
                  );
                  // The host terminal still learns the write failed.
                  throw error instanceof Error ? error : new Error(String(error));
                },
              ),
          },
    [sessionId, runId],
  );
  return (
    <View style={styles.panel}>
      <RunnerRunHeader
        run={run}
        name={run?.name ?? runId}
        sessionDirectory={session.sessionDirectory}
        action={
          live && sessionId !== null ? (
            <RunnerStopButton
              testID="runner-shell-stop"
              name={run?.name ?? runId}
              stopping={stopping}
              failed={session.stopFailure?.runId === runId}
              onStop={() => requestRunnerStop(sendSessionFrame, sessionId, runId)}
            />
          ) : null
        }
      />
      <View style={styles.terminal}>
        {request === undefined ? (
          <Text style={styles.meta}>
            {t('runner.ui.selectASessionToAttachToThisRunnerLabel', 'Select a session to attach to this runner.')}
          </Text>
        ) : (
          renderRunnerTerminal?.(request)
        )}
      </View>
      {inputError === '' ? null : (
        <InfoStrip
          message={t('runner.ui.inputFailed', 'Could not send keys to {name}. Try again.', {
            name: run?.name ?? runId,
          })}
          actionLabel={t('runner.ui.dismissLabel', 'Dismiss')}
          onAction={() => setInputError('')}
        />
      )}
      <View style={styles.actions}>
        {run ? (
          <Button
            testID="runner-shell-search"
            variant="outline"
            onPress={() => openTransientTab(runnerLogTab(run))}
            style={styles.action}
          >
            <SearchIcon size={14} />
            {t('runner.ui.searchOutputLabel', 'Search output')}
          </Button>
        ) : null}
        {live && sessionId !== null ? (
          <Button
            testID="runner-shell-interrupt"
            variant="outline"
            accessibilityHint={t('runner.ui.interruptHint', 'Send Ctrl-C to what is running; the runner keeps going')}
            onPress={() =>
              sendRunnerInput(sessionId, runId, '\u0003').then(
                () => setInputError(''),
                (error: unknown) =>
                  setInputError(
                    error instanceof Error
                      ? runnerApiErrorText(runnerApiErrorCode(error.cause), error.message, translate)
                      : String(error),
                  ),
              )
            }
            style={styles.action}
          >
            {t('runner.ui.interruptLabel', 'Interrupt')}
          </Button>
        ) : null}
      </View>
    </View>
  );
}
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  panel: {
    flex: 1,
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    backgroundColor: theme.colors.bg,
  },
  actions: { flexDirection: 'row', gap: theme.spacing(2) },
  action: { flex: 1 },
  terminal: { flex: 1 },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
  },
}));
