import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  Button,
  collapseLines,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  resultTextLines,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { nativeAuthorToolFile, nativeAuthorToolTab } from '../_lib/authorToolFile.native';

const COLLAPSED_LINES = 8;

/** Native Author tool outcomes use the same shared timeline shell as the host's tools. */
export function AuthorToolMessage(props: ToolMessageRenderProps) {
  const t = useT();
  const { toolName, args, result, output, running, isError, sessionId } = props;
  const opening = toolName === 'open_authoring_file';
  const file = opening ? nativeAuthorToolFile(result) : undefined;
  const tab = opening && !running && !isError ? nativeAuthorToolTab(sessionId, result) : undefined;
  const unavailable = opening && !running && !isError && result !== null && tab === undefined;
  const failed = isError || unavailable;
  const summary = opening
    ? file?.alias === undefined
      ? typeof args.path === 'string'
        ? args.path
        : 'document'
      : `${file.alias} · ${file.path}`
    : toolName === 'use_author_tools' && typeof args.name === 'string'
      ? args.name
      : '';
  const lines = resultTextLines(result, output);
  const collapsed = collapseLines(lines, COLLAPSED_LINES, false);
  return (
    <MessageItem tone={toolTone({ running, isError: failed })} expandable={collapsed.hidden > 0}>
      {({ expanded }) => {
        const view = expanded ? collapseLines(lines, COLLAPSED_LINES, true) : collapsed;
        return (
          <>
            <MessageItemHeader title={toolName}>{summary}</MessageItemHeader>
            {view.shown.length > 0 || running || failed || opening ? (
              <MessageItemBody testID={`tool-result-${toolName}`}>
                {view.shown.map((line, index) => (
                  <Text key={index} selectable style={[styles.line, isError && styles.error]}>
                    {line}
                  </Text>
                ))}
                {view.hidden > 0 ? (
                  <MessageItemStatus expands>
                    {t('author.ui.moreLines', '{count} more line(s)', { count: view.hidden })}
                  </MessageItemStatus>
                ) : null}
                {opening || running || isError ? (
                  <MessageItemStatus tone={failed ? 'error' : running ? 'running' : undefined}>
                    {isError
                      ? t('author.ui.statusFailed', 'failed')
                      : running
                        ? opening
                          ? t('author.ui.statusValidating', 'validating')
                          : t('author.ui.statusRunning', 'running')
                        : unavailable
                          ? t('author.ui.statusUnavailable', 'unavailable')
                          : tab === undefined
                            ? t('author.ui.statusWaiting', 'waiting')
                            : t('author.ui.statusReady', 'ready')}
                  </MessageItemStatus>
                ) : null}
                {tab !== undefined ? (
                  <Button
                    variant="outline"
                    onPress={() => {
                      props.openTransientTab(tab);
                      props.openTab(tab.id);
                    }}
                  >
                    {t('author.ui.openInAuthor', 'Open in Author')}
                  </Button>
                ) : null}
              </MessageItemBody>
            ) : null}
          </>
        );
      }}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  line: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.dim,
  },
  error: { color: theme.colors.red },
}));
