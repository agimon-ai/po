import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  Button,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  resultTextLines,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { artifactMoveDetails, artifactMoveSummary } from '../_lib/artifactMoveActivity';

/** The artifacts_move_to_space tool's timeline item, also drawn for the same move recorded inside an exec. A settled move shows its reference and opens it in Space; a failure says so without the raw error, which can carry local paths. */
export function ArtifactMoveToolMessage({
  args,
  result,
  output,
  running,
  isError,
  toolName,
  openPage,
}: ToolMessageRenderProps) {
  const t = useT();
  const settled = !running && !isError;
  const { reference, partial } = settled ? artifactMoveDetails(result) : { reference: undefined, partial: false };
  // Results recorded before details existed keep their text and get no action.
  const lines = isError || reference !== undefined ? [] : resultTextLines(result, output);
  return (
    <MessageItem
      tone={toolTone({ running, isError })}
      expandable={isError || reference !== undefined || lines.length > 0}
    >
      {({ expanded }) => (
        <>
          <MessageItemHeader title={t('artifact.ui.moveCard', 'Move to space')}>
            <View testID="tool-call-artifacts_move_to_space" style={styles.summary}>
              <Text numberOfLines={1} style={styles.primary}>
                {artifactMoveSummary(toolName, args, t)}
              </Text>
            </View>
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody testID="tool-result-artifacts_move_to_space" style={styles.body}>
              {running ? (
                <MessageItemStatus tone="running">{t('artifact.ui.working', 'working')}</MessageItemStatus>
              ) : null}
              {isError ? (
                <Text style={styles.error}>{t('artifact.ui.moveCardFailed', "Po couldn't move this file.")}</Text>
              ) : null}
              {reference !== undefined ? (
                <>
                  <Text selectable style={styles.dim}>
                    {reference}
                    {partial ? t('artifact.ui.copyKept', ' (session copy kept)') : ''}
                  </Text>
                  {openPage ? (
                    <Button variant="ghost" size="sm" onPress={() => openPage('space', reference)}>
                      {t('artifact.ui.openInSpace', 'Open in Space')}
                    </Button>
                  ) : null}
                </>
              ) : null}
              {lines.map((line, index) => (
                <Text key={`${String(index)}-${line}`} selectable style={styles.dim}>
                  {line}
                </Text>
              ))}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', minWidth: 0 },
  primary: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
  },
  body: { gap: theme.spacing(1) },
  dim: { color: theme.colors.dim, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base },
  error: { color: theme.colors.red, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base },
}));
