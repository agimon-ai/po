import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  ArrowRightIcon,
  Button,
  fontOf,
  InfoStrip,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export function StartSessionToolMessage({
  args,
  result,
  output,
  running,
  isError,
  openSession,
}: ToolMessageRenderProps) {
  const t = useT();
  const details = result?.details;
  const sessionId =
    details && typeof details === 'object' && 'sessionId' in details && typeof details.sessionId === 'string'
      ? details.sessionId
      : '';
  const promptError =
    details && typeof details === 'object' && 'promptError' in details && typeof details.promptError === 'string'
      ? details.promptError.trim()
      : '';
  return (
    <MessageItem tone={toolTone({ running, isError })}>
      {/* no-untranslated-jsx: ignore - tool identifier */}
      <MessageItemHeader title="start_session">
        <Text numberOfLines={1} style={styles.name}>
          {typeof args.name === 'string' ? args.name : ''}
        </Text>
      </MessageItemHeader>
      <MessageItemBody style={styles.body}>
        {typeof args.brief === 'string' ? (
          <Text selectable style={styles.text}>
            {args.brief}
          </Text>
        ) : null}
        {typeof args.workspaceId === 'string' ? (
          <Text selectable style={styles.metadata}>
            {t('team.ui.workspace', 'Workspace:')} {args.workspaceId}
          </Text>
        ) : null}
        {isError ? (
          <Text selectable accessibilityRole="alert" style={styles.error}>
            {output || t('team.ui.sessionCouldNotBeStarted', 'Session could not be started')}
          </Text>
        ) : running ? (
          <MessageItemStatus tone="running">{t('team.ui.startingSession', 'Starting session')}</MessageItemStatus>
        ) : sessionId ? (
          <View style={styles.result}>
            {promptError ? (
              <>
                <MessageItemStatus tone="error">
                  {t('team.ui.sessionStartedPromptFailed', 'Session started, first prompt failed')}
                </MessageItemStatus>
                <InfoStrip message={promptError} />
              </>
            ) : (
              <MessageItemStatus tone="ok">{t('team.ui.sessionStarted', 'Session started')}</MessageItemStatus>
            )}
            <View style={styles.footer}>
              <Text selectable style={styles.metadata}>
                {sessionId}
              </Text>
              {openSession ? (
                <Button
                  variant="link"
                  size="sm"
                  testID="tool-result-start-session-open"
                  onPress={() => openSession(sessionId)}
                  style={styles.open}
                >
                  <Text style={styles.openText}>{t('team.ui.openSession', 'Open session')}</Text>
                  <ArrowRightIcon size={14} color="green" />
                </Button>
              ) : null}
            </View>
          </View>
        ) : output ? (
          <Text selectable style={styles.text}>
            {output}
          </Text>
        ) : null}
      </MessageItemBody>
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  body: { gap: theme.spacing(2) },
  result: { gap: theme.spacing(2) },
  footer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: theme.spacing(4),
    rowGap: theme.spacing(1),
  },
  open: { paddingHorizontal: 0 },
  openText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.green,
  },
  name: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    color: theme.colors.hi,
    fontWeight: theme.fontWeight.semibold,
  },
  text: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.text },
  metadata: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  error: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.red },
}));
