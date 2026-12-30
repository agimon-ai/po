import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  fontOf,
  Markdown,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { loadSkillName, resultText, skillBody } from '../_lib/skillToolView';

/**
 * The load_skill tool's timeline item on native, as the web's: the skill name
 * in the header and, once expanded, the instructions the agent read.
 */
export function LoadSkillToolMessage({ args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const name = loadSkillName(args);
  const body = result === null || isError ? '' : skillBody(resultText(result, output));
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Preserve the technical tool identifier. */}
          <MessageItemHeader title="load_skill">
            <View testID="tool-call-load_skill" style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.primary]}>
                {name}
              </Text>
            </View>
          </MessageItemHeader>
          {!expanded ? null : isError ? (
            <MessageItemBody testID="tool-result-load_skill">
              <Text selectable style={[styles.sans, styles.error]}>
                {resultText(result, output)}
              </Text>
            </MessageItemBody>
          ) : result === null ? (
            running ? (
              <MessageItemBody testID="tool-result-load_skill">
                <MessageItemStatus tone="running">{t('skill.ui.running', 'running')}</MessageItemStatus>
              </MessageItemBody>
            ) : null
          ) : body.length === 0 ? null : (
            <MessageItemBody testID="tool-result-load_skill">
              <Markdown text={body} />
            </MessageItemBody>
          )}
        </>
      )}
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
  primary: { flexShrink: 1, color: theme.colors.text },
  error: { color: theme.colors.red },
}));
