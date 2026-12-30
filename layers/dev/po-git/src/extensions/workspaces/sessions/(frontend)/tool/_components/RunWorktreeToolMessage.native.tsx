import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItem, MessageItemBody, MessageItemHeader, toolTone } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** The branch the tool's own result names, which reads better than the opaque worktree id the call passed. */
function resultBranch(details: unknown): string | undefined {
  if (typeof details !== 'object' || details === null || !('records' in details)) return undefined;
  const [record] = Array.isArray(details.records) ? (details.records as unknown[]) : [];
  return typeof record === 'object' && record !== null && 'branch' in record && typeof record.branch === 'string'
    ? record.branch
    : undefined;
}

/** The run_worktree tool's timeline item on native, as the web's: what happened to which worktree, output on open. */
export function RunWorktreeToolMessage({ args, output, running, isError, result }: ToolMessageRenderProps) {
  const t = useT();
  const action = typeof args.action === 'string' ? args.action : '';
  const subject =
    typeof args.branch === 'string'
      ? args.branch
      : (resultBranch(result?.details) ?? (typeof args.id === 'string' ? args.id : ''));
  const verb = running
    ? t('git.tool.isRunning', 'is running')
    : isError
      ? t('git.tool.couldNot', 'could not {action}', { action: action || t('git.tool.run', 'run') })
      : t('git.tool.finished', 'finished');
  const label = action ? `${action.replace(/_/g, ' ')} ` : '';
  const failure = isError && !running ? output.split('\n')[0] : '';
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={output.trim().length > 0}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={t('git.tool.worktree', 'worktree')}>
            <View testID="tool-call-run_worktree" style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.text]}>
                {isError && !running ? verb : `${label}${verb}`}
                {subject ? ' ' : ''}
                {subject ? <Text style={styles.mono}>{subject}</Text> : null}
                {running ? '...' : failure ? `: ${failure}` : ''}
              </Text>
            </View>
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody testID="tool-result-run_worktree">
              <Text style={[styles.mono, isError ? styles.error : styles.dim]}>{output}</Text>
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  strong: { fontWeight: '600', color: theme.colors.hi },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  error: { color: theme.colors.red },
}));
